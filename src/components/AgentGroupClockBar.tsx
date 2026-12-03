"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import { Modal } from "@/components/Modal";

/**
 * Clock in / out for an agent group. Assistants and managers only.
 * Clock state is per group: clocking out only stops an assistant from
 * typing in this agent group until they clock in here again.
 */
export function AgentGroupClockBar({
  roomId,
  onChange,
}: {
  roomId: string;
  /** null while the first load is in flight (avoids composer flash). */
  onChange: (clockedIn: boolean | null) => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [clockedIn, setClockedIn] = useState<boolean | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Pending clock action waiting for confirmation. */
  const [confirmFor, setConfirmFor] = useState<boolean | null>(null);

  const apply = useCallback(
    (next: boolean | null) => {
      setClockedIn(next);
      onChange(next);
    },
    [onChange],
  );

  useEffect(() => {
    let cancelled = false;
    let channel: RealtimeChannel | null = null;
    setReady(false);
    setError(null);
    setConfirmFor(null);
    apply(null);

    void (async () => {
      const { data, error: rpcError } = await supabase.rpc("get_my_staff_clock", {
        p_room: roomId,
      });
      if (cancelled) return;
      if (rpcError) {
        setError(rpcError.message || "Could not load clock status.");
        setReady(true);
        return;
      }
      if (typeof data === "boolean") {
        apply(data);
        setError(null);
      }
      setReady(true);

      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      // Own row only (RLS); keeps other tabs/devices in sync.
      channel = supabase
        .channel(`staff-clock-self-${roomId}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "staff_clock",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            const row = payload.new as {
              clocked_in?: boolean;
              room_id?: string;
            } | null;
            if (!row || row.room_id !== roomId) return;
            if (typeof row.clocked_in === "boolean") apply(row.clocked_in);
          },
        )
        .subscribe();
    })();

    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [apply, roomId, supabase]);

  function requestClock(next: boolean) {
    if (busy || !ready || clockedIn === null) return;
    // Already out: ignore. Already in: also ignore (no duplicate Clocking in!).
    if (next === clockedIn) return;
    setConfirmFor(next);
  }

  async function setClock(next: boolean) {
    if (busy || !ready || clockedIn === null) return;
    if (next === clockedIn) return;
    const previous = clockedIn;
    setConfirmFor(null);
    setBusy(true);
    setError(null);
    apply(next);
    const { data, error: rpcError } = await supabase.rpc("set_staff_clock", {
      p_room: roomId,
      p_clocked_in: next,
    });
    setBusy(false);
    if (rpcError) {
      apply(previous);
      setError(rpcError.message || "Could not update clock.");
      return;
    }
    if (typeof data === "boolean") {
      apply(data);
    }
  }

  const confirmingIn = confirmFor === true;
  const inNow = clockedIn === true;
  const outNow = clockedIn === false;

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-paper px-3 py-1.5">
        <button
          type="button"
          disabled={busy || !ready}
          aria-pressed={inNow}
          onClick={() => requestClock(true)}
          className={`h-8 rounded-full px-3 text-[12px] font-semibold disabled:opacity-50 ${
            inNow
              ? "bg-brand-600 text-white"
              : "bg-mist text-ink hover:bg-line"
          }`}
        >
          Clocking in!
        </button>
        <button
          type="button"
          disabled={busy || !ready}
          aria-pressed={outNow}
          onClick={() => requestClock(false)}
          className={`h-8 rounded-full px-3 text-[12px] font-semibold disabled:opacity-50 ${
            outNow
              ? "bg-ink-soft text-white ring-1 ring-line-strong"
              : "bg-mist text-ink hover:bg-line"
          }`}
        >
          Clocked out!
        </button>
        {!ready && !error && (
          <span className="text-[12px] text-muted">Loading clock…</span>
        )}
        {error && (
          <span className="text-[12px] text-red-600 dark:text-red-400">{error}</span>
        )}
      </div>

      <Modal
        title={confirmingIn ? "Clock in" : "Clock out"}
        open={confirmFor !== null}
        onClose={() => {
          if (!busy) setConfirmFor(null);
        }}
      >
        <p className="text-[14px] text-ink">
          Are you sure you want to {confirmingIn ? "clock in" : "clock out"}?
        </p>
        <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmFor(null)}
            className="h-10 rounded-xl bg-mist px-4 text-[13px] font-semibold text-ink hover:bg-line disabled:opacity-50 sm:h-9"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || confirmFor === null}
            onClick={() => {
              if (confirmFor !== null) void setClock(confirmFor);
            }}
            className={`h-10 rounded-xl px-4 text-[13px] font-semibold text-white disabled:opacity-50 sm:h-9 ${
              confirmingIn
                ? "bg-brand-600 hover:bg-brand-700"
                : "bg-ink-soft hover:bg-[#1c1d21]"
            }`}
          >
            {busy
              ? "Working…"
              : confirmingIn
                ? "Yes, clock in"
                : "Yes, clock out"}
          </button>
        </div>
      </Modal>
    </>
  );
}
