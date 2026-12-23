"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import { beatStatusTab, leaveStatusTab } from "@/lib/assistant-offline";
import type { Role } from "@/lib/types";

const PresenceContext = createContext<ReadonlySet<string>>(new Set());

/**
 * Re-assert presence while this tab / Windows app is still open (including
 * when it is minimized or in the background). Closing the tab/app removes
 * the channel so others flip to offline.
 */
const HEARTBEAT_MS = 25_000;
const REJOIN_MS = 1_500;

/** One presence channel per tab; presence key = userId collapses a
 *  user's multiple tabs into a single online entry. */
export function PresenceProvider({
  userId,
  children,
}: {
  userId: string;
  role?: Role;
  children: React.ReactNode;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [online, setOnline] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    let channel: RealtimeChannel | null = null;
    let cancelled = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let rejoinTimer: ReturnType<typeof setTimeout> | null = null;
    let joining = false;
    const tabId = crypto.randomUUID();
    beatStatusTab(tabId);
    const touchClock = () => {
      void fetch("/api/clock-presence", {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }).catch(() => undefined);
    };
    touchClock();
    const tabBeat = setInterval(() => {
      beatStatusTab(tabId);
      touchClock();
    }, 10_000);

    const syncOnline = () => {
      if (!channel) return;
      const state = channel.presenceState<{ user_id: string }>();
      setOnline(new Set(Object.values(state).flat().map((m) => m.user_id)));
    };

    const stopHeartbeat = () => {
      if (heartbeat != null) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
    };

    const trackSelf = async () => {
      if (!channel || cancelled) return;
      try {
        await channel.track({ user_id: userId });
      } catch {
        // Socket may be mid-reconnect; the next SUBSCRIBED/heartbeat retries.
      }
    };

    const startHeartbeat = () => {
      stopHeartbeat();
      heartbeat = setInterval(() => {
        void trackSelf();
      }, HEARTBEAT_MS);
    };

    const leaveChannel = (ch: RealtimeChannel | null) => {
      if (!ch) return;
      void ch.untrack().finally(() => {
        void supabase.removeChannel(ch);
      });
    };

    const scheduleRejoin = () => {
      if (cancelled || rejoinTimer != null) return;
      rejoinTimer = setTimeout(() => {
        rejoinTimer = null;
        void join();
      }, REJOIN_MS);
    };

    const join = async () => {
      if (cancelled || joining) return;
      joining = true;
      try {
        await ensureRealtimeAuth(supabase);
        if (cancelled) return;

        // Replace any dead channel before opening a new one.
        const previous = channel;
        channel = null;
        stopHeartbeat();
        if (previous) {
          void supabase.removeChannel(previous);
        }

        const next = supabase.channel("presence:global", {
          config: { presence: { key: userId } },
        });
        channel = next;
        next
          .on("presence", { event: "sync" }, syncOnline)
          .subscribe(async (status) => {
            if (cancelled || channel !== next) return;
            if (status === "SUBSCRIBED") {
              await trackSelf();
              startHeartbeat();
              return;
            }
            // Dropped sockets: rebuild so backgrounded apps come back online
            // instead of staying grey until a full reload.
            if (
              status === "CHANNEL_ERROR" ||
              status === "TIMED_OUT" ||
              status === "CLOSED"
            ) {
              stopHeartbeat();
              scheduleRejoin();
            }
          });
      } finally {
        joining = false;
      }
    };

    void join();

    // Backgrounding must NOT untrack. Coming back to the window (or the
    // network) re-asserts presence immediately; the heartbeat covers the
    // time spent minimized. If a pagehide looked like an unload but the
    // document survived (iOS), the channel is gone and we rejoin.
    // Working / Break / Off Work is only changed by the status buttons.
    // touchClock clears a fresh pending close after a short app-switch.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      touchClock();
      if (channel) void trackSelf();
      else void join();
    };
    const onOnline = () => {
      touchClock();
      void trackSelf();
      scheduleRejoin();
    };
    const onFocus = () => {
      touchClock();
      void trackSelf();
    };

    // Closing the tab / quitting the Windows app: leave presence right away
    // so others go offline without waiting for the socket timeout.
    // iOS also fires pagehide when freezing the page into bfcache
    // (event.persisted). That is not an unload — keep the channel.
    // Clock stays open until a manual Clocked out! — never auto-out here.
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      stopHeartbeat();
      if (rejoinTimer != null) {
        clearTimeout(rejoinTimer);
        rejoinTimer = null;
      }
      const ch = channel;
      channel = null;
      leaveChannel(ch);
      leaveStatusTab(tabId);
    };

    const onPageShow = () => {
      touchClock();
      if (channel) void trackSelf();
      else void join();
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      stopHeartbeat();
      clearInterval(tabBeat);
      if (rejoinTimer != null) clearTimeout(rejoinTimer);
      const ch = channel;
      channel = null;
      if (ch) void supabase.removeChannel(ch);
    };
  }, [supabase, userId]);

  return (
    <PresenceContext.Provider value={online}>
      {children}
    </PresenceContext.Provider>
  );
}

export const useOnlineUsers = () => useContext(PresenceContext);

export function useIsOnline(id?: string | null) {
  const s = useContext(PresenceContext);
  return !!id && s.has(id);
}
