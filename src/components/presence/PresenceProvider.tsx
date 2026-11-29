"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import type { Role } from "@/lib/types";

const PresenceContext = createContext<ReadonlySet<string>>(new Set());

const TAB_KEY = "icc-assistant-tabs";

function tabList(): string[] {
  try {
    const raw = localStorage.getItem(TAB_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function saveTabs(tabs: string[]) {
  try {
    localStorage.setItem(TAB_KEY, JSON.stringify(tabs));
  } catch {
    /* private mode */
  }
}

/** Tell the server this assistant went offline (last tab closed). */
function reportAssistantOffline() {
  try {
    if (typeof navigator !== "undefined" && navigator.sendBeacon) {
      navigator.sendBeacon("/api/assistant-offline");
      return;
    }
  } catch {
    /* fall through */
  }
  void fetch("/api/assistant-offline", {
    method: "POST",
    keepalive: true,
    credentials: "same-origin",
  }).catch(() => {});
}

/** One presence channel per tab; presence key = userId collapses a
 *  user's multiple tabs into a single online entry. */
export function PresenceProvider({
  userId,
  role,
  children,
}: {
  userId: string;
  role?: Role;
  children: React.ReactNode;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [online, setOnline] = useState<ReadonlySet<string>>(new Set());
  const tabId = useRef(
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `t-${Math.random().toString(36).slice(2)}`,
  );
  const isAssistant = role === "assistant";

  useEffect(() => {
    let channel: RealtimeChannel | null = null;
    let cancelled = false;

    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase.channel("presence:global", {
        config: { presence: { key: userId } },
      });
      channel
        .on("presence", { event: "sync" }, () => {
          const state = channel!.presenceState<{ user_id: string }>();
          setOnline(new Set(Object.values(state).flat().map((m) => m.user_id)));
        })
        .subscribe(async (status) => {
          if (status === "SUBSCRIBED") {
            await channel!.track({ user_id: userId });
          }
        });
    })();

    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, userId]);

  // Assistants: last open tab closing → Off Work.
  useEffect(() => {
    if (!isAssistant) return;
    const id = tabId.current;
    const tabs = tabList().filter((t) => t !== id);
    tabs.push(id);
    saveTabs(tabs);

    const leaveIfLast = () => {
      const next = tabList().filter((t) => t !== id);
      saveTabs(next);
      if (next.length === 0) reportAssistantOffline();
    };

    const onPageHide = () => leaveIfLast();
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("beforeunload", onPageHide);

    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onPageHide);
      leaveIfLast();
    };
  }, [isAssistant]);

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
