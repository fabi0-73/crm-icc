"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronUp, MonitorUp } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { useCall } from "@/components/call/CallProvider";
import { publicDisplayName } from "@/lib/display-name";
import {
  formatClockIn,
  formatShiftProgress,
  type ScreenShareExpected,
} from "@/lib/screen-share-roster";
import { createClient } from "@/lib/supabase/client";

/** Supervisors' view of who should be in the ICC Remote session right now. */
export function ScreenShareRosterPanel({ onStage }: { onStage: boolean }) {
  const { selfId, sharing, groupPeers } = useCall();
  const supabase = useMemo(() => createClient(), []);
  const [rows, setRows] = useState<ScreenShareExpected[] | null>(null);
  const [error, setError] = useState(false);
  const [open, setOpen] = useState(true);

  useEffect(() => {
    if (window.matchMedia("(max-width: 767px)").matches) setOpen(false);
  }, []);

  useEffect(() => {
    let stopped = false;
    const load = async () => {
      const { data, error: loadError } = await supabase.rpc("list_screen_share_expected");
      if (stopped) return;
      setError(Boolean(loadError));
      if (!loadError) setRows((data ?? []) as ScreenShareExpected[]);
    };
    void load();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 30_000);
    return () => {
      stopped = true;
      window.clearInterval(id);
    };
  }, [supabase]);

  const peers = new Map(groupPeers.map((p) => [p.id, p]));
  const state = (id: string) => {
    if (id === selfId) return { present: true, sharing };
    const peer = peers.get(id);
    return { present: Boolean(peer), sharing: Boolean(peer?.sharing) };
  };
  const list = [...(rows ?? [])].sort(
    (a, b) => Number(state(a.user_id).present) - Number(state(b.user_id).present),
  );
  const missing = list.filter((r) => !state(r.user_id).present).length;

  return (
    <div
      className={`absolute right-3 z-10 flex w-72 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-xl bg-[#16181d]/95 text-white shadow-lg ring-1 ring-white/15 ${
        onStage
          ? "top-[calc(max(1rem,env(safe-area-inset-top))+6.5rem)] max-h-[calc(100%-20rem)]"
          : "top-3 max-h-[calc(100%-1.5rem)]"
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex shrink-0 items-center gap-2 px-3 py-2.5 text-left text-[13px] font-semibold hover:bg-white/5"
      >
        <MonitorUp className="size-4" />
        <span className="flex-1">Screen share list ({list.length})</span>
        {missing > 0 && (
          <span className="rounded-full bg-red-500/90 px-2 py-0.5 text-[11px]">
            {missing} missing
          </span>
        )}
        {open ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
      </button>
      {open && (
        <ul className="min-h-0 flex-1 overflow-y-auto border-t border-white/10 p-1.5">
          {error && rows === null && (
            <li className="px-2 py-3 text-[13px] text-red-300">Could not load the list.</li>
          )}
          {!error && rows === null && (
            <li className="px-2 py-3 text-[13px] text-white/60">Loading…</li>
          )}
          {rows?.length === 0 && (
            <li className="px-2 py-3 text-[13px] text-white/60">
              Nobody from the list is on shift. Add people from the ICC Remote chat.
            </li>
          )}
          {list.map((r) => {
            const name = publicDisplayName(r);
            const s = state(r.user_id);
            const status =
              r.work_status === "break"
                ? "On break"
                : r.work_status === "off_work"
                  ? "Off work"
                  : !s.present
                    ? "Missing"
                    : s.sharing
                      ? "Sharing"
                      : "In session, not sharing";
            const dot =
              status === "Missing"
                ? "bg-red-400"
                : status === "Sharing"
                  ? "bg-emerald-400"
                  : status === "In session, not sharing"
                    ? "bg-amber-400"
                    : "bg-white/40";
            return (
              <li key={r.user_id} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5">
                <Avatar name={name} size="sm" userId={r.user_id} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[13px] font-medium">{name}</p>
                  <p className="truncate text-[11px] text-white/60">
                    In {formatClockIn(r.clock_in_at)} ET ·{" "}
                    {formatShiftProgress(r.worked_seconds, r.goal_seconds)}
                  </p>
                  <p className="flex items-center gap-1.5 text-[11px] text-white/80">
                    <span className={`size-2 rounded-full ${dot}`} aria-hidden />
                    {status}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
