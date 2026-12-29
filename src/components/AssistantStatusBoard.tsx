"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import {
  formatMinutes,
  useAssistantStatuses,
} from "@/components/presence/AssistantStatusProvider";
import { publicDisplayName } from "@/lib/display-name";
import { STATUS_EMOJI } from "@/lib/room-emoji";
import { createClient } from "@/lib/supabase/client";

type BreakRow = {
  user_id: string;
  full_name: string | null;
  public_name: string | null;
  break_minutes: number;
};

/** Eastern calendar day (America/New_York), midnight to midnight. */
function easternCalendarDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/**
 * Managers / admins / owners: Break list for one shift day.
 * Today = people currently on Break. Past days = who had break time that day.
 */
export function AssistantStatusBoard({ dark = false }: { dark?: boolean }) {
  const { canView } = useAssistantStatuses();
  const supabase = useMemo(() => createClient(), []);
  const [open, setOpen] = useState(false);
  const [day, setDay] = useState(easternCalendarDay);
  const [rows, setRows] = useState<BreakRow[]>([]);
  const isToday = day === easternCalendarDay();

  const load = useCallback(async () => {
    if (!canView || !day) return;
    const { data } = await supabase.rpc("list_breaks_on_day", { p_day: day });
    setRows((data ?? []) as BreakRow[]);
  }, [canView, day, supabase]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!canView || !isToday) return;
    const id = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(id);
  }, [canView, isToday, load]);

  if (!canView) return null;

  const summary =
    rows.length === 0
      ? isToday
        ? "Nobody on break"
        : "No breaks this day"
      : isToday
        ? `${rows.length} on break`
        : `${rows.length} with break time`;

  const shell = dark
    ? "mt-3 overflow-hidden rounded-xl border border-white/10 bg-white/[0.04]"
    : "mt-3 overflow-hidden rounded-xl border border-line bg-paper";
  const label = dark ? "text-white/85" : "text-ink";
  const muted = dark ? "text-white/45" : "text-muted";
  const rowText = dark ? "text-white/80" : "text-ink";
  const empty = dark ? "text-white/35" : "text-muted";
  const input = dark
    ? "h-7 rounded-md border border-white/15 bg-transparent px-2 text-[12px] text-white/80"
    : "h-7 rounded-md border border-line bg-paper px-2 text-[12px] text-ink";

  return (
    <div className={shell}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`flex w-full items-center gap-2 px-2.5 py-2 text-left text-[12.5px] font-semibold transition-colors ${label} ${
          dark ? "hover:bg-white/[0.04]" : "hover:bg-mist"
        }`}
      >
        <span aria-hidden className="text-[14px] leading-none">
          {STATUS_EMOJI.break}
        </span>
        <span className="min-w-0 flex-1 truncate">
          Break
          <span className={`font-medium ${muted}`}> · {summary}</span>
        </span>
        <ChevronDown
          className={`size-3.5 shrink-0 opacity-60 transition-transform ${
            open ? "rotate-180" : ""
          }`}
          aria-hidden
        />
      </button>
      {open && (
        <div
          className={`space-y-2 border-t px-2.5 py-2 ${
            dark ? "border-white/10" : "border-line"
          }`}
        >
          <label
            className={`flex items-center justify-between gap-2 text-[11px] ${muted}`}
          >
            Day
            <input
              type="date"
              value={day}
              aria-label="Break day"
              onChange={(e) => setDay(e.target.value)}
              className={input}
            />
          </label>
          {rows.length === 0 ? (
            <p className={`px-1 py-1 text-[12px] ${empty}`}>{summary}</p>
          ) : (
            <ul className="space-y-0.5">
              {rows.map((r) => {
                const name = publicDisplayName({
                  full_name: r.full_name || "Staff",
                  public_name: r.public_name,
                });
                return (
                  <li
                    key={r.user_id}
                    className={`flex items-center gap-2 rounded-md px-1 py-1 text-[12.5px] ${rowText}`}
                  >
                    <Avatar
                      name={name}
                      size="sm"
                      userId={r.user_id}
                      className="!h-6 !w-6 !text-[9px]"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {STATUS_EMOJI.break} {name}
                    </span>
                    <span className={`shrink-0 tabular-nums ${muted}`}>
                      {formatMinutes(r.break_minutes)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
