"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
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
  isAssistant: boolean;
  statuses: Map<string, AssistantStatusRow>;
  myStatus: AssistantStatusRow | null;
  busy: boolean;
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
  const canView = role === "admin" || role === "manager";
  const isAssistant = role === "assistant";
  const [statuses, setStatuses] = useState<Map<string, AssistantStatusRow>>(
    () => new Map(),
  );
  const [myStatus, setMyStatusState] = useState<AssistantStatusRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  const refresh = useCallback(async () => {
    if (canView) {
      const { data } = await supabase.rpc("list_assistant_statuses");
      const map = new Map<string, AssistantStatusRow>();
      for (const row of (data ?? []) as Array<Record<string, unknown>>) {
        const id = String(row.user_id);
        map.set(id, {
          user_id: id,
          status: asStatus(row.status as string),
          status_since: String(row.status_since ?? new Date().toISOString()),
          working_minutes: Number(row.working_minutes ?? 0),
          break_minutes: Number(row.break_minutes ?? 0),
          full_name: (row.full_name as string) ?? null,
          public_name: (row.public_name as string) ?? null,
        });
      }
      setStatuses(map);
    }
    if (isAssistant) {
      const { data } = await supabase.rpc("get_my_assistant_status");
      const row = (data as Array<Record<string, unknown>> | null)?.[0];
      if (row) {
        setMyStatusState({
          user_id: userId,
          status: asStatus(row.status as string),
          status_since: String(row.status_since ?? new Date().toISOString()),
          working_minutes: Number(row.working_minutes ?? 0),
          break_minutes: Number(row.break_minutes ?? 0),
        });
      } else {
        setMyStatusState({
          user_id: userId,
          status: "off_work",
          status_since: new Date().toISOString(),
          working_minutes: 0,
          break_minutes: 0,
        });
      }
    }
  }, [canView, isAssistant, supabase, userId]);

  useEffect(() => {
    void refresh();
  }, [refresh, tick]);

  // Refresh live minute totals while Working/Break.
  useEffect(() => {
    if (!isAssistant && !canView) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 60_000);
    return () => window.clearInterval(id);
  }, [isAssistant, canView]);

  useEffect(() => {
    if (!canView) return;
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase
        .channel("assistant-work-status")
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
  }, [canView, refresh, supabase]);

  const setMyStatus = useCallback(
    async (status: AssistantStatusValue) => {
      if (!isAssistant || busy) return;
      setBusy(true);
      const { data, error } = await supabase.rpc("set_assistant_status", {
        p_status: status,
      });
      setBusy(false);
      if (error) {
        console.warn("set_assistant_status", error.message);
        return;
      }
      const row = data as Record<string, unknown> | null;
      if (row) {
        setMyStatusState({
          user_id: userId,
          status: asStatus(row.status as string),
          status_since: String(row.status_since ?? new Date().toISOString()),
          working_minutes: Number(row.working_minutes ?? 0),
          break_minutes: Number(row.break_minutes ?? 0),
        });
      }
      await refresh();
    },
    [busy, isAssistant, refresh, supabase, userId],
  );

  const value = useMemo<Ctx>(
    () => ({
      canView,
      isAssistant,
      statuses,
      myStatus,
      busy,
      setMyStatus,
      refresh,
    }),
    [canView, isAssistant, statuses, myStatus, busy, setMyStatus, refresh],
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
      isAssistant: false,
      statuses: new Map<string, AssistantStatusRow>(),
      myStatus: null,
      busy: false,
      setMyStatus: async () => {},
      refresh: async () => {},
    } satisfies Ctx;
  }
  return ctx;
}
