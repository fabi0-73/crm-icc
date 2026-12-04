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
 * Clock state is per group: clocking out only stops an assistant from
 * typing in this agent group until they clock in here again.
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
    // No row means assistants are in by default, while managers start out
    // of each group until they explicitly clock into that group.
    if (!data) return { clockedIn: userRole !== "manager", updatedMs: 0 };
    const ms = Date.parse(data.updated_at);
    return {
      clockedIn: data.clocked_in === true,
      updatedMs: Number.isFinite(ms) ? ms : 0,
    };
  }, [roomId, supabase, userId, userRole]);

  const acceptOwnClock = useCallback(
    (synced: OwnClock) => {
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

      const synced = await readOwnClock();
      if (cancelled || epochRef.current !== epoch) return;
      if (synced) {
        const stamp = synced.updatedMs > 0 ? synced.updatedMs : null;
        if (shouldApplyRemoteClock(stamp, lastAcceptedMs.current)) {
          acceptOwnClock(synced);
        }
        setError(null);
      } else {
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
      }
      setReady(true);
    })();

    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [acceptOwnClock, apply, readOwnClock, roomId, supabase, userId]);

  function requestClock(next: boolean) {
    if (busyRef.current || !ready || clockedIn === null) return;
    // Always confirm. Skipping when the highlight already matches left
    // Clocking in! and Clocked out! dead after a stale status.
    setConfirmFor(next);
  }

  async function setClock(next: boolean) {
    if (busyRef.current || !ready || clockedIn === null) return;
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
      } else if (typeof data === "boolean") {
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
