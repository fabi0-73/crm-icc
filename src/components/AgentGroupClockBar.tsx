"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import { Modal } from "@/components/Modal";

type OwnClock = { clockedIn: boolean; updatedMs: number };

/** Apply a remote row only when it is this user's and not older than
 *  the status already on screen. Equal timestamps still apply so a
 *  same-millisecond write is not dropped. A missing timestamp is kept
 *  only before any dated status has been seen. */
function shouldApplyRemoteClock(eventMs: number | null, acceptedMs: number): boolean {
  if (eventMs == null) return acceptedMs === 0;
  return eventMs >= acceptedMs;
}

function eventTime(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Clock in / out for an agent group. Assistants and managers only.
 * Typing access only — does not set Working / Off Work (Office clock does).
 * Clock state is per group: clocking out only stops typing in this agent
 * group until they clock in here again.
 */
export function AgentGroupClockBar({
  roomId,
  userId,
  userRole,
  onChange,
}: {
  roomId: string;
  userId: string;
  userRole: "assistant" | "manager";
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
  /** True while a clock request is reading back the saved row. */
  const busyRef = useRef(false);
  /** Newest staff_clock.updated_at applied for this user in this room. */
  const lastAcceptedMs = useRef(0);
  /** Own-row change that arrived during a request; applied if it is newer. */
  const pendingRemote = useRef<OwnClock | null>(null);
  /** Bumped when the room changes so a late request cannot write the next room. */
  const epochRef = useRef(0);

  const apply = useCallback(
    (next: boolean | null) => {
      setClockedIn(next);
      onChange(next);
    },
    [onChange],
  );

  const readOwnClock = useCallback(async (): Promise<OwnClock | null> => {
    const { data, error: readError } = await supabase
      .from("staff_clock")
      .select("clocked_in, updated_at")
      .eq("user_id", userId)
      .eq("room_id", roomId)
      .maybeSingle();
    if (readError) return null;
    // No row = clocked out. Everyone must press Clocking in! (posts chat text).
    if (!data) return { clockedIn: false, updatedMs: 0 };
    const ms = Date.parse(data.updated_at);
    return {
      clockedIn: data.clocked_in === true,
      updatedMs: Number.isFinite(ms) ? ms : 0,
    };
  }, [roomId, supabase, userId]);

  const acceptOwnClock = useCallback(
    (synced: OwnClock) => {
      const stamp = synced.updatedMs > 0 ? synced.updatedMs : null;
      if (!shouldApplyRemoteClock(stamp, lastAcceptedMs.current)) return;
      if (synced.updatedMs >= lastAcceptedMs.current) {
        lastAcceptedMs.current = synced.updatedMs;
      }
      apply(synced.clockedIn);
    },
    [apply],
  );

  useEffect(() => {
    let cancelled = false;
    let channel: RealtimeChannel | null = null;
    const epoch = ++epochRef.current;
    lastAcceptedMs.current = 0;
    pendingRemote.current = null;
    busyRef.current = false;
    setBusy(false);
    setReady(false);
    setError(null);
    setConfirmFor(null);
    apply(null);

    const loadOwnClock = async () => {
      const synced = await readOwnClock();
      if (cancelled || epochRef.current !== epoch) return;
      if (synced) {
        acceptOwnClock(synced);
        setError(null);
        return;
      }
      const { data, error: rpcError } = await supabase.rpc("get_my_staff_clock", {
        p_room: roomId,
      });
      if (cancelled || epochRef.current !== epoch) return;
      if (rpcError) {
        setError(rpcError.message || "Could not load clock status.");
      } else if (typeof data === "boolean" && lastAcceptedMs.current === 0) {
        apply(data);
        setError(null);
      }
    };

    void (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      // This user's row only. Managers can read every clock row, so a
      // room-wide listener would paint someone else's status on these buttons.
      channel = supabase
        .channel(`staff-clock-self-${roomId}-${userId}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "staff_clock",
            filter: `user_id=eq.${userId}`,
          },
          (payload) => {
            if (epochRef.current !== epoch) return;
            const row = payload.new as {
              clocked_in?: boolean;
              room_id?: string;
              user_id?: string;
              updated_at?: string;
            } | null;
            if (!row || row.user_id !== userId || row.room_id !== roomId) return;
            if (typeof row.clocked_in !== "boolean") return;
            const ms = eventTime(row.updated_at);
            if (!shouldApplyRemoteClock(ms, lastAcceptedMs.current)) return;
            if (busyRef.current) {
              if (ms == null) return;
              const pending = pendingRemote.current;
              if (!pending || ms >= pending.updatedMs) {
                pendingRemote.current = { clockedIn: row.clocked_in, updatedMs: ms };
              }
              return;
            }
            if (ms != null) lastAcceptedMs.current = ms;
            apply(row.clocked_in);
          },
        )
        .subscribe();

      await loadOwnClock();
      if (!cancelled && epochRef.current === epoch) setReady(true);
    })();

    // Phone/PWA: after background punch-out or a missed realtime event,
    // refresh when the page is shown again so buttons match the server.
    const onReturn = () => {
      if (document.visibilityState === "hidden") return;
      if (cancelled || epochRef.current !== epoch || busyRef.current) return;
      void loadOwnClock();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("pageshow", onReturn);
    window.addEventListener("focus", onReturn);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onReturn);
      window.removeEventListener("focus", onReturn);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [acceptOwnClock, apply, readOwnClock, roomId, supabase, userId]);

  function requestClock(next: boolean) {
    if (busyRef.current || !ready || clockedIn === null) return;
    // Already in that state — do not open confirm or send again.
    if (clockedIn === next) return;
    setConfirmFor(next);
  }

  async function setClock(next: boolean) {
    if (busyRef.current || !ready || clockedIn === null) return;
    // Guard double-submit / pressing the active action again.
    if (clockedIn === next) return;
    const epoch = epochRef.current;
    const previous = clockedIn;
    busyRef.current = true;
    setConfirmFor(null);
    setBusy(true);
    setError(null);
    apply(next);
    try {
      const { data, error: rpcError } = await supabase.rpc("set_staff_clock", {
        p_room: roomId,
        p_clocked_in: next,
      });
      if (epochRef.current !== epoch) return;
      if (rpcError) setError(rpcError.message || "Could not update clock.");
      // Re-read after the write so a lost response or an older realtime
      // event cannot put the buttons back on the previous status.
      const synced = await readOwnClock();
      if (epochRef.current !== epoch) return;
      if (synced) {
        acceptOwnClock(synced);
      } else if (rpcError) {
        apply(previous);
      } else if (
        typeof data === "boolean" &&
        shouldApplyRemoteClock(null, lastAcceptedMs.current)
      ) {
        apply(data);
      }
      // A newer own-row event may have arrived while this request was
      // in flight (the other tab, or this write's own realtime). It
      // wins over the rollback and over a read that lost the race.
      const pending = pendingRemote.current;
      pendingRemote.current = null;
      if (pending && pending.updatedMs > lastAcceptedMs.current) {
        lastAcceptedMs.current = pending.updatedMs;
        apply(pending.clockedIn);
      }
    } finally {
      if (epochRef.current === epoch) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }

  const confirmingIn = confirmFor === true;
  const inNow = clockedIn === true;
  const outNow = clockedIn === false;

  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-desk-border bg-desk-alt px-3 py-2">
        <button
          type="button"
          disabled={busy || !ready || inNow}
          aria-pressed={inNow}
          title={inNow ? "Already clocked in — clock out first" : undefined}
          onClick={() => requestClock(true)}
          className={`h-9 rounded-full px-3.5 text-[12px] font-bold disabled:cursor-not-allowed ${
            inNow
              ? "bg-desk-accent text-desk-on-accent opacity-100"
              : "border border-desk-strong bg-transparent text-desk-text hover:bg-desk-hover disabled:opacity-50"
          }`}
        >
          Clocking in!
        </button>
        <button
          type="button"
          disabled={busy || !ready || outNow}
          aria-pressed={outNow}
          title={outNow ? "Already clocked out — clock in first" : undefined}
          onClick={() => requestClock(false)}
          className={`h-9 rounded-full px-3.5 text-[12px] font-bold disabled:cursor-not-allowed ${
            outNow
              ? "border border-desk-strong bg-desk-panel text-desk-text opacity-100"
              : "border border-desk-strong bg-transparent text-desk-text hover:bg-desk-hover disabled:opacity-50"
          }`}
        >
          Clocked out!
        </button>
        {!ready && !error && (
          <span className="text-[12px] text-desk-muted">Loading clock…</span>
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
        <p className="text-[14px] text-desk-text">
          Are you sure you want to {confirmingIn ? "clock in" : "clock out"}?
        </p>
        <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmFor(null)}
            className="h-10 rounded-[10px] bg-desk-soft px-4 text-[13px] font-semibold text-desk-text hover:bg-desk-hover disabled:opacity-50 sm:h-9"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy || confirmFor === null}
            onClick={() => {
              if (confirmFor !== null) void setClock(confirmFor);
            }}
            className={`h-10 rounded-[9px] px-4 text-[13px] font-semibold disabled:opacity-50 sm:h-9 ${
              confirmingIn
                ? "bg-desk-accent text-desk-on-accent hover:brightness-110"
                : "bg-desk-danger text-white hover:brightness-110"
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
