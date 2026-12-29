"use client";

import { useEffect, useMemo, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { MonitorX, X } from "lucide-react";
import { useCall } from "@/components/call/CallProvider";
import {
  canManageScreenShareRoster,
  SCREEN_SHARE_ROOM_ID,
  type ScreenShareMissing,
} from "@/lib/screen-share-roster";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";

const key = (m: ScreenShareMissing) => `${m.user_id}:${m.missing_since}`;

/** In-app alert when a listed person is missing from the screen share session. */
export function ScreenShareMissingAlerts() {
  const { selfId, userRole, phase, call, groupPeers, joinGroupCall } = useCall();
  const supervisor = canManageScreenShareRoster(userRole);
  const enabled = supervisor || userRole === "assistant";
  const supabase = useMemo(() => createClient(), []);
  const [rows, setRows] = useState<ScreenShareMissing[]>([]);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let channel: RealtimeChannel | null = null;
    const load = async () => {
      const { data, error } = await supabase
        .from("screen_share_missing")
        .select("user_id, call_id, video, name, missing_since")
        .order("missing_since", { ascending: false });
      if (!stopped && !error) setRows((data ?? []) as ScreenShareMissing[]);
    };
    void load();
    void ensureRealtimeAuth(supabase).then(() => {
      if (stopped) return;
      channel = supabase
        .channel(`screen-share-missing:${selfId}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "screen_share_missing" },
          () => void load(),
        )
        .subscribe((status) => {
          if (status === "SUBSCRIBED") void load();
        });
    });
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 90_000);
    return () => {
      stopped = true;
      window.clearInterval(id);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [enabled, selfId, supabase]);

  const inSession = call?.roomId === SCREEN_SHARE_ROOM_ID && phase !== "idle";
  const present = new Set(inSession ? [selfId, ...groupPeers.map((p) => p.id)] : []);
  const visible = rows.filter((m) => !dismissed.has(key(m)) && !present.has(m.user_id));
  if (!enabled || visible.length === 0) return null;

  const dismiss = (m: ScreenShareMissing) =>
    setDismissed((prev) => new Set(prev).add(key(m)));

  return (
    <div className="pointer-events-none fixed top-20 left-1/2 z-[125] flex w-80 max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-col gap-2">
      {visible.slice(0, 4).map((m) => {
        const mine = m.user_id === selfId;
        return (
          <div
            key={key(m)}
            role="alert"
            className="pointer-events-auto flex items-start gap-2.5 rounded-xl bg-[#2a1619]/95 px-3 py-2.5 text-white shadow-lg ring-1 ring-red-400/40"
          >
            <MonitorX className="mt-0.5 size-4 shrink-0 text-red-300" />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium">
                {mine
                  ? "You are not in the screen share session."
                  : `${m.name} is missing from the screen share session.`}
              </p>
              {mine && phase === "idle" && (
                <button
                  type="button"
                  onClick={() =>
                    void joinGroupCall({
                      callId: m.call_id,
                      roomId: SCREEN_SHARE_ROOM_ID,
                      roomName: "ICC Remote",
                      video: m.video,
                    })
                  }
                  className="mt-1.5 rounded-full bg-emerald-600 px-3 py-1 text-[12px] font-semibold hover:bg-emerald-700"
                >
                  Join session
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismiss(m)}
              aria-label="Dismiss"
              className="rounded-full p-0.5 text-white/60 hover:bg-white/10 hover:text-white"
            >
              <X className="size-4" />
            </button>
          </div>
        );
      })}
      {visible.length > 4 && (
        <p className="pointer-events-auto rounded-full bg-[#2a1619]/95 px-3 py-1 text-center text-[12px] text-white">
          {visible.length - 4} more missing
        </p>
      )}
    </div>
  );
}
