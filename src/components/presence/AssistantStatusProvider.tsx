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

type Ctx = {
  canView: boolean;
  /** Assistant or manager: may set their own status. */
  canSet: boolean;
  statuses: Map<string, AssistantStatusRow>;
  myStatus: AssistantStatusRow | null;
  busy: boolean;
  lastError: string | null;
  setMyStatus: (status: AssistantStatusValue) => Promise<void>;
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
      const { data, error } = await supabase.rpc("get_my_assistant_status");
      if (error) {
        // Don't clobber a good local status with a failed read.
        console.warn("get_my_assistant_status", error.message);
        return;
      }
      const raw = parseRpcRow(data);
      if (raw) {
        setMyStatusState(rowFrom(raw, userId));
      }
      // If empty, keep whatever we already show (never force Off Work).
    }
  }, [canView, canSet, supabase, userId]);

  useEffect(() => {
    void refresh();
  }, [refresh, tick]);

  useEffect(() => {
    if (!canSet && !canView) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 60_000);
    return () => window.clearInterval(id);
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
    async (status: AssistantStatusValue) => {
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
        const { data, error } = await supabase.rpc("set_assistant_status", {
          p_status: status,
        });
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
      busy,
      lastError,
      setMyStatus,
      refresh,
    }),
    [canView, canSet, statuses, myStatus, busy, lastError, setMyStatus, refresh],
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
      busy: false,
      lastError: null,
      setMyStatus: async () => {},
      refresh: async () => {},
    } satisfies Ctx;
  }
  return ctx;
}
