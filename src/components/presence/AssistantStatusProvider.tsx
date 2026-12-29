"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import { markStatusJustSet } from "@/lib/assistant-offline";
import type { Role } from "@/lib/types";

export type AssistantStatusValue = "working" | "break" | "off_work";

export type AssistantStatusRow = {
  user_id: string;
  status: AssistantStatusValue;
  status_since: string;
  working_minutes: number;
  break_minutes: number;
  full_name?: string | null;
  public_name?: string | null;
};

export type BreakRulesRow = {
  user_id: string;
  shift_started_at: string | null;
  shift_ends_at: string | null;
  cutoff_at: string | null;
  work_seconds: number;
  work_to_main_seconds: number;
  main_status: string;
  main_deadline_at: string | null;
  main_window_left_seconds: number | null;
  can_break: boolean;
  break_kind: string | null;
  max_break_seconds: number | null;
  remaining_break_seconds: number | null;
  break_limit_minutes: number | null;
  effective_cap_minutes: number | null;
  break_used_seconds: number;
  cooldown_ends_at: string | null;
  cooldown_left_seconds: number;
  current_break_kind: string | null;
  current_break_started_at: string | null;
  current_break_max_seconds: number | null;
  standing_end_time: string | null;
  override_end_time: string | null;
  override_day: string | null;
  message: string | null;
};

type Ctx = {
  canView: boolean;
  /** Assistant or manager: may set their own status. */
  canSet: boolean;
  statuses: Map<string, AssistantStatusRow>;
  myStatus: AssistantStatusRow | null;
  breakRules: BreakRulesRow | null;
  busy: boolean;
  lastError: string | null;
  setMyStatus: (
    status: AssistantStatusValue,
    breakMinutes?: number,
  ) => Promise<void>;
  refresh: () => Promise<void>;
};

const AssistantStatusContext = createContext<Ctx | null>(null);

export function statusLabel(s: AssistantStatusValue): string {
  if (s === "working") return "Working";
  if (s === "break") return "Break";
  return "Off Work";
}

export function formatMinutes(total: number): string {
  const n = Math.max(0, Math.floor(total || 0));
  if (n < 60) return `${n}m`;
  const h = Math.floor(n / 60);
  const m = n % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function asStatus(v: string | null | undefined): AssistantStatusValue {
  if (v === "working" || v === "break" || v === "off_work") return v;
  return "off_work";
}

function rowFrom(raw: Record<string, unknown> | null | undefined, userId: string): AssistantStatusRow {
  return {
    user_id: userId,
    status: asStatus(raw?.status as string | undefined),
    status_since: String(raw?.status_since ?? new Date().toISOString()),
    working_minutes: Number(raw?.working_minutes ?? 0),
    break_minutes: Number(raw?.break_minutes ?? 0),
    full_name: (raw?.full_name as string) ?? null,
    public_name: (raw?.public_name as string) ?? null,
  };
}

function parseRpcRow(data: unknown): Record<string, unknown> | null {
  if (!data) return null;
  if (Array.isArray(data)) {
    const first = data[0];
    return first && typeof first === "object"
      ? (first as Record<string, unknown>)
      : null;
  }
  if (typeof data === "object") return data as Record<string, unknown>;
  return null;
}

function breakRulesFrom(raw: Record<string, unknown> | null): BreakRulesRow | null {
  if (!raw) return null;
  return {
    user_id: String(raw.user_id ?? ""),
    shift_started_at: (raw.shift_started_at as string) ?? null,
    shift_ends_at: (raw.shift_ends_at as string) ?? null,
    cutoff_at: (raw.cutoff_at as string) ?? null,
    work_seconds: Number(raw.work_seconds ?? 0),
    work_to_main_seconds: Number(raw.work_to_main_seconds ?? 0),
    main_status: String(raw.main_status ?? "n_a"),
    main_deadline_at: (raw.main_deadline_at as string) ?? null,
    main_window_left_seconds:
      raw.main_window_left_seconds == null
        ? null
        : Number(raw.main_window_left_seconds),
    can_break: Boolean(raw.can_break),
    break_kind: (raw.break_kind as string) ?? null,
    max_break_seconds:
      raw.max_break_seconds == null ? null : Number(raw.max_break_seconds),
    remaining_break_seconds:
      raw.remaining_break_seconds == null
        ? null
        : Number(raw.remaining_break_seconds),
    break_limit_minutes:
      raw.break_limit_minutes == null ? null : Number(raw.break_limit_minutes),
    effective_cap_minutes:
      raw.effective_cap_minutes == null
        ? null
        : Number(raw.effective_cap_minutes),
    break_used_seconds: Number(raw.break_used_seconds ?? 0),
    cooldown_ends_at: (raw.cooldown_ends_at as string) ?? null,
    cooldown_left_seconds: Number(raw.cooldown_left_seconds ?? 0),
    current_break_kind: (raw.current_break_kind as string) ?? null,
    current_break_started_at: (raw.current_break_started_at as string) ?? null,
    current_break_max_seconds:
      raw.current_break_max_seconds == null
        ? null
        : Number(raw.current_break_max_seconds),
    standing_end_time: (raw.standing_end_time as string) ?? null,
    override_end_time: (raw.override_end_time as string) ?? null,
    override_day: (raw.override_day as string) ?? null,
    message: (raw.message as string) ?? null,
  };
}

export function AssistantStatusProvider({
  userId,
  role,
  children,
}: {
  userId: string;
  role: Role;
  children: React.ReactNode;
}) {
  const supabase = useMemo(() => createClient(), []);
  const canView = role === "admin" || role === "owner" || role === "manager";
  const canSet = role === "assistant" || role === "manager";
  const [statuses, setStatuses] = useState<Map<string, AssistantStatusRow>>(
    () => new Map(),
  );
  const [myStatus, setMyStatusState] = useState<AssistantStatusRow | null>(null);
  const [breakRules, setBreakRules] = useState<BreakRulesRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const busyRef = useRef(false);
  const myStatusRef = useRef<AssistantStatusRow | null>(null);
  myStatusRef.current = myStatus;

  const refresh = useCallback(async () => {
    if (canView) {
      const { data, error } = await supabase.rpc("list_assistant_statuses");
      if (!error) {
        const map = new Map<string, AssistantStatusRow>();
        for (const row of (data ?? []) as Array<Record<string, unknown>>) {
          const id = String(row.user_id);
          map.set(id, rowFrom(row, id));
        }
        setStatuses(map);
        // Managers: keep own status in sync from the list when present.
        if (canSet) {
          const mine = map.get(userId);
          if (mine) setMyStatusState(mine);
        }
      }
    }
    if (canSet) {
      const [{ data, error }, rulesRes] = await Promise.all([
        supabase.rpc("get_my_assistant_status"),
        supabase.rpc("get_my_break_rules"),
      ]);
      if (error) {
        // Don't clobber a good local status with a failed read.
        console.warn("get_my_assistant_status", error.message);
        return;
      }
      const raw = parseRpcRow(data);
      if (raw) {
        setMyStatusState(rowFrom(raw, userId));
      }
      if (!rulesRes.error) {
        setBreakRules(breakRulesFrom(parseRpcRow(rulesRes.data)));
      }
      // If empty, keep whatever we already show (never force Off Work).
    }
  }, [canView, canSet, supabase, userId]);

  useEffect(() => {
    void refresh();
  }, [refresh, tick]);

  useEffect(() => {
    if (!canSet && !canView) return;
    // Hidden tabs skip the poll. A visible tab catches up on the next tick
    // and when it becomes visible again.
    const id = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      setTick((t) => t + 1);
    }, 30_000);
    const onVisible = () => {
      if (document.visibilityState === "visible") setTick((t) => t + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [canSet, canView]);

  useEffect(() => {
    if (!canView && !canSet) return;
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase
        .channel(`assistant-work-status:${userId}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "assistant_work_status" },
          () => {
            void refresh();
          },
        )
        .subscribe();
    })();
    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [canView, canSet, refresh, supabase, userId]);

  const setMyStatus = useCallback(
    async (status: AssistantStatusValue, breakMinutes?: number) => {
      if (!canSet || busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setLastError(null);
      const prev = myStatusRef.current;
      // Skip offline beacon races right after a manual click (reload/deploy).
      markStatusJustSet();
      setMyStatusState(
        rowFrom(
          {
            status,
            status_since: new Date().toISOString(),
            working_minutes: prev?.working_minutes ?? 0,
            break_minutes: prev?.break_minutes ?? 0,
          },
          userId,
        ),
      );
      try {
        const args: { p_status: string; p_break_minutes?: number } = {
          p_status: status,
        };
        if (status === "break") {
          // Short breaks must be 5 or 10 — reject stale clients sending 15/20.
          if (breakMinutes != null && breakMinutes !== 5 && breakMinutes !== 10) {
            setLastError("Pick a 5 or 10 minute break");
            await refresh();
            return;
          }
          if (breakMinutes != null) {
            args.p_break_minutes = breakMinutes;
          }
        }
        const { data, error } = await supabase.rpc("set_assistant_status", args);
        if (error) {
          console.warn("set_assistant_status", error.message);
          setLastError(error.message);
          await refresh();
          return;
        }
        const raw = parseRpcRow(data);
        if (raw && asStatus(raw.status as string) === status) {
          setMyStatusState(rowFrom(raw, userId));
        } else {
          // Keep optimistic status even if the return payload is oddly shaped.
          setMyStatusState((cur) =>
            cur && cur.status === status
              ? cur
              : rowFrom({ status, ...(raw ?? {}) }, userId),
          );
        }
        // Confirm from DB without allowing an empty read to wipe the choice.
        await refresh();
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [canSet, refresh, supabase, userId],
  );

  const value = useMemo<Ctx>(
    () => ({
      canView,
      canSet,
      statuses,
      myStatus,
      breakRules,
      busy,
      lastError,
      setMyStatus,
      refresh,
    }),
    [
      canView,
      canSet,
      statuses,
      myStatus,
      breakRules,
      busy,
      lastError,
      setMyStatus,
      refresh,
    ],
  );

  return (
    <AssistantStatusContext.Provider value={value}>
      {children}
    </AssistantStatusContext.Provider>
  );
}

export function useAssistantStatuses() {
  const ctx = useContext(AssistantStatusContext);
  if (!ctx) {
    return {
      canView: false,
      canSet: false,
      statuses: new Map<string, AssistantStatusRow>(),
      myStatus: null,
      breakRules: null,
      busy: false,
      lastError: null,
      setMyStatus: async () => {},
      refresh: async () => {},
    } satisfies Ctx;
  }
  return ctx;
}

export function formatBreakSeconds(total: number): string {
  const n = Math.max(0, Math.floor(total || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  if (m && s) return `${m}m ${s}s`;
  if (m) return `${m}m`;
  return `${s}s`;
}
