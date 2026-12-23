"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createClient } from "@/lib/supabase/client";
import type { Role } from "@/lib/types";

type OfficeClockRow = {
  clocked_in: boolean;
  updated_at: string | null;
  day_work_hours: number;
  day_break_minutes: number;
  day_work_seconds: number;
  day_goal_seconds: number;
  shift_ended_notice: boolean;
};

type OfficeClockContextValue = {
  enabled: boolean;
  row: OfficeClockRow | null;
  busy: boolean;
  error: string | null;
  toggle: () => Promise<void>;
  refresh: () => Promise<void>;
};

const OfficeClockContext = createContext<OfficeClockContextValue | null>(null);

const SHIFT_ENDED_BODY =
  "Your daily work goal was reached. Office hours stopped automatically. Clock out of your agent group if you are still clocked in there.";

export function canUseOfficeClock(role: Role | string): boolean {
  return role === "assistant" || role === "manager";
}

const CLOCK_IN_REMINDER =
  "Please clock in at the Office to start your shift and to your assigned agent group.";

export function OfficeClockProvider({
  role,
  children,
}: {
  role: Role | string;
  children: ReactNode;
}) {
  const enabled = canUseOfficeClock(role);
  const isAssistant = role === "assistant";
  const [row, setRow] = useState<OfficeClockRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState(false);
  const [clockInReminder, setClockInReminder] = useState(false);
  const [clockInReminderChecked, setClockInReminderChecked] = useState(false);

  const refresh = useCallback(async () => {
    if (!enabled) return;
    const supabase = createClient();
    const { data, error: rpcError } = await supabase.rpc("get_my_office_clock");
    if (rpcError) {
      setError(rpcError.message);
      return;
    }
    const first = Array.isArray(data) ? data[0] : data;
    if (!first) {
      const empty: OfficeClockRow = {
        clocked_in: false,
        updated_at: null,
        day_work_hours: 8,
        day_break_minutes: 65,
        day_work_seconds: 0,
        day_goal_seconds: 8 * 3600,
        shift_ended_notice: false,
      };
      setRow(empty);
      setError(null);
      if (isAssistant && !clockInReminderChecked) {
        setClockInReminderChecked(true);
        setClockInReminder(true);
      }
      return;
    }
    const next = first as OfficeClockRow;
    setRow(next);
    setError(null);
    if (next.shift_ended_notice) setBanner(true);
    // One check per app open: remind assistants who are not Office-in.
    if (isAssistant && !clockInReminderChecked) {
      setClockInReminderChecked(true);
      if (!next.clocked_in && !next.shift_ended_notice) {
        setClockInReminder(true);
      }
    }
    if (next.clocked_in) setClockInReminder(false);
  }, [enabled, isAssistant, clockInReminderChecked]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const id = window.setInterval(() => void refresh(), 15_000);
    return () => window.clearInterval(id);
  }, [enabled, refresh]);

  const toggle = useCallback(async () => {
    if (!enabled || !row || busy) return;
    const next = !row.clocked_in;
    // Clock out ends paid hours — confirm so a mis-tap does not cut the day short.
    if (
      !next &&
      typeof window !== "undefined" &&
      !window.confirm(
        "Office clock out now? Your worked hours stop at this moment.",
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    // Optimistic: hours follow office_clock_events; show the target state immediately.
    setRow((prev) => (prev ? { ...prev, clocked_in: next } : prev));
    const supabase = createClient();
    const { error: rpcError } = await supabase.rpc("set_office_clock", {
      p_clocked_in: next,
    });
    if (rpcError) {
      setBusy(false);
      setError(rpcError.message);
      await refresh();
      return;
    }
    await refresh();
    setBusy(false);
  }, [enabled, row, busy, refresh]);

  async function dismissBanner() {
    setBanner(false);
    const supabase = createClient();
    await supabase.rpc("ack_office_shift_ended_notice");
    await refresh();
  }

  const value = useMemo(
    () => ({ enabled, row, busy, error, toggle, refresh }),
    [enabled, row, busy, error, toggle, refresh],
  );

  return (
    <OfficeClockContext.Provider value={value}>
      {children}
      {enabled && banner && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/45 p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="office-shift-ended-title"
            className="w-full max-w-sm rounded-[14px] border border-desk-border bg-desk-panel p-5 shadow-lift"
          >
            <p
              id="office-shift-ended-title"
              className="text-[15px] font-semibold text-desk-text"
            >
              Shift ended
            </p>
            <p className="mt-2 text-[14px] leading-snug text-desk-muted">
              {SHIFT_ENDED_BODY}
            </p>
            <button
              type="button"
              onClick={() => void dismissBanner()}
              className="mt-4 h-11 w-full rounded-[9px] bg-desk-accent text-[13px] font-semibold text-desk-on-accent hover:brightness-110"
            >
              OK
            </button>
          </div>
        </div>
      )}
      {isAssistant && clockInReminder && !banner && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/45 p-4">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="office-clock-in-reminder-title"
            className="w-full max-w-sm rounded-[14px] border border-desk-border bg-desk-panel p-5 shadow-lift"
          >
            <p
              id="office-clock-in-reminder-title"
              className="text-[15px] font-semibold text-desk-text"
            >
              Office clock in
            </p>
            <p className="mt-2 text-[14px] leading-snug text-desk-muted">
              {CLOCK_IN_REMINDER}
            </p>
            <button
              type="button"
              onClick={() => setClockInReminder(false)}
              className="mt-4 h-11 w-full rounded-[9px] bg-desk-accent text-[13px] font-semibold text-desk-on-accent hover:brightness-110"
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </OfficeClockContext.Provider>
  );
}

export function OfficeClockButton({ dark = false }: { dark?: boolean }) {
  const ctx = useContext(OfficeClockContext);
  if (!ctx?.enabled) return null;

  const inShift = Boolean(ctx.row?.clocked_in);
  const label = inShift ? "Office clock out" : "Office clock in";

  return (
    <div className="flex flex-col items-end gap-0.5">
      <button
        type="button"
        disabled={ctx.busy || ctx.row == null}
        onClick={() => void ctx.toggle()}
        className="h-9 shrink-0 rounded-[9px] px-3 text-[12px] font-bold transition-opacity focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent disabled:opacity-50"
        style={
          inShift
            ? { background: "#dc2626", color: "#fff" }
            : { background: "#2bb5c4", color: "#06242a" }
        }
        title={ctx.error ?? label}
      >
        {ctx.busy ? "…" : label}
      </button>
      {ctx.error && (
        <p
          className="max-w-[9rem] truncate text-[10px]"
          style={{ color: dark ? "#fca5a5" : "#b91c1c" }}
          title={ctx.error}
        >
          {ctx.error}
        </p>
      )}
    </div>
  );
}
