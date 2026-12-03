"use client";

/**
 * Shown only to admins, owners, and managers, and only on top of a
 * screenshare that is already on screen. Names someone who is actually
 * sharing and has had no mouse/keyboard input. Away cards stay until
 * dismissed or they return; "back" cards auto-dismiss shortly.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { X } from "lucide-react";
import { useCall } from "@/components/call/CallProvider";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import {
  DIALER_BACK_TOAST_MS,
  DIALER_IDLE_LABEL,
  dialerAwayShown,
} from "@/lib/dialer-idle";

type ActivityRow = { user_id: string; away: boolean };
type Card = {
  id: string;
  userId: string;
  name: string;
  body: string;
  kind: "away" | "back";
};

export function ScreenshareIdleNotices({ compact = false }: { compact?: boolean }) {
  const { selfId, userRole, phase, call, groupPeers, remoteHasVideo } = useCall();
  const supervisor =
    userRole === "admin" || userRole === "owner" || userRole === "manager";
  const supabase = useMemo(() => createClient(), []);
  const [cards, setCards] = useState<Card[]>([]);
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  // Only people who are actually sharing (not every peer in the call).
  const sharers = useMemo(() => {
    const map = new Map<string, string>();
    if (!call || phase !== "in-call") return map;
    if (call.group) {
      for (const peer of groupPeers) {
        if (peer.sharing && peer.id !== selfId) {
          map.set(peer.id, peer.name);
        }
      }
      return map;
    }
    // 1:1 audio call with remote video = their screen (product convention).
    if (
      !call.video &&
      remoteHasVideo &&
      call.peerId &&
      call.peerId !== selfId
    ) {
      map.set(call.peerId, call.peerName);
    }
    return map;
  }, [call, phase, groupPeers, selfId, remoteHasVideo]);

  const sharersRef = useRef(sharers);
  sharersRef.current = sharers;
  const inShare = sharers.size > 0;

  const dismiss = (id: string) => {
    const timer = timers.current.get(id);
    if (timer) clearTimeout(timer);
    timers.current.delete(id);
    setCards((prev) => prev.filter((card) => card.id !== id));
  };

  const dismissUser = (userId: string) => {
    setCards((prev) => {
      for (const card of prev) {
        if (card.userId !== userId) continue;
        const timer = timers.current.get(card.id);
        if (timer) clearTimeout(timer);
        timers.current.delete(card.id);
      }
      return prev.filter((card) => card.userId !== userId);
    });
  };

  const showAway = (userId: string, name: string) => {
    dismissUser(userId);
    const id = `away-${userId}`;
    setCards((prev) => [
      ...prev,
      {
        id,
        userId,
        name,
        body: `No mouse or keyboard activity for ${DIALER_IDLE_LABEL}`,
        kind: "away",
      },
    ]);
    // Sticky until dismiss or they come back — no auto-dismiss.
  };

  const showBack = (userId: string, name: string) => {
    dismissUser(userId);
    const id = `back-${userId}-${Date.now()}`;
    setCards((prev) => [
      ...prev,
      {
        id,
        userId,
        name,
        body: "Back at their computer",
        kind: "back",
      },
    ]);
    const timer = setTimeout(() => dismiss(id), DIALER_BACK_TOAST_MS);
    timers.current.set(id, timer);
  };

  useEffect(() => {
    if (!supervisor || !inShare) return;
    let cancelled = false;
    let channel: RealtimeChannel | null = null;

    const apply = (row: ActivityRow, announceBack: boolean) => {
      if (!row?.user_id || !sharersRef.current.has(row.user_id)) return;
      const name = sharersRef.current.get(row.user_id) || "Someone";
      if (row.away) {
        if (dialerAwayShown.has(row.user_id)) return;
        dialerAwayShown.add(row.user_id);
        showAway(row.user_id, name);
        return;
      }
      if (!dialerAwayShown.has(row.user_id)) return;
      dialerAwayShown.delete(row.user_id);
      if (announceBack) showBack(row.user_id, name);
      else dismissUser(row.user_id);
    };

    (async () => {
      const { data } = await supabase
        .from("dialer_activity")
        .select("user_id, away")
        .eq("away", true);
      if (cancelled) return;
      for (const row of (data ?? []) as ActivityRow[]) apply(row, false);

      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase
        .channel(`screenshare-idle-${Math.random().toString(36).slice(2, 9)}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "dialer_activity" },
          (payload) => {
            if (cancelled) return;
            const next = payload.new as ActivityRow | null;
            if (!next?.user_id) return;
            apply(next, true);
          },
        )
        .subscribe();
    })();

    return () => {
      cancelled = true;
      for (const timer of timers.current.values()) clearTimeout(timer);
      timers.current.clear();
      setCards([]);
      if (channel) void supabase.removeChannel(channel);
    };
    // show/dismiss close over the latest sharer map via sharersRef.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supervisor, inShare, supabase]);

  useEffect(() => {
    // Do not wipe the whole set when sharers briefly goes empty (layout
    // flicker); that caused minimize to re-hydrate every away toast.
    if (sharers.size === 0) return;
    for (const id of [...dialerAwayShown]) {
      if (!sharers.has(id)) dialerAwayShown.delete(id);
    }
  }, [sharers]);

  if (!supervisor || cards.length === 0) return null;

  // Fixed to the viewport (mounted once in CallProvider) so Full ↔ mini
  // does not remount this tree and re-fire away toasts.
  return (
    <div
      className={
        compact
          ? "fixed right-3 bottom-[calc(env(safe-area-inset-bottom)+14.5rem)] z-[120] flex w-60 flex-col gap-1 sm:right-4 sm:bottom-[calc(1rem+14.5rem)] sm:w-64"
          : "fixed right-4 top-20 z-[120] flex w-72 flex-col gap-2"
      }
    >
      {cards.map((card) => (
        <div
          key={card.id}
          role="status"
          className="pointer-events-auto flex items-start gap-2 rounded-xl bg-[#16181d]/95 px-3 py-2.5 text-white shadow-lg ring-1 ring-white/15"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-semibold leading-tight">
              {card.name}
            </p>
            <p className="mt-0.5 text-[12px] leading-snug text-white/70">
              {card.body}
            </p>
          </div>
          <button
            type="button"
            onClick={() => dismiss(card.id)}
            aria-label="Close"
            className="rounded-full p-0.5 text-white/70 hover:bg-white/15 hover:text-white"
          >
            <X className="size-4" />
          </button>
        </div>
      ))}
    </div>
  );
}
