"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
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

/** Shift day in Europe/Tirane (noon starts a new day) — matches private.shift_day. */
function tiraneShiftDay(d = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Tirane",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  let year = Number(pick("year"));
  let month = Number(pick("month"));
  let day = Number(pick("day"));
  let hour = Number(pick("hour"));
  if (hour === 24) hour = 0;
  if (hour < 12) {
    const prev = new Date(Date.UTC(year, month - 1, day));
    prev.setUTCDate(prev.getUTCDate() - 1);
    year = prev.getUTCFullYear();
    month = prev.getUTCMonth() + 1;
    day = prev.getUTCDate();
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Managers / admins / owners: Break list for one shift day.
 * Today = people currently on Break. Past days = who had break time that day.
 */
export function AssistantStatusBoard({ dark = false }: { dark?: boolean }) {
  const { canView } = useAssistantStatuses();
  const supabase = useMemo(() => createClient(), []);
  const [open, setOpen] = useState(true);
  const [day, setDay] = useState(tiraneShiftDay);
  const [rows, setRows] = useState<BreakRow[]>([]);
  const isToday = day === tiraneShiftDay();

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

  const shell = dark
    ? "mt-3 rounded-lg border border-white/10 bg-white/[0.04] p-2"
    : "mt-3 rounded-xl border border-line bg-paper p-3";
  const label = dark ? "text-white/70" : "text-ink";
  const muted = dark ? "text-white/40" : "text-muted";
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
        className={`flex w-full items-center justify-between gap-2 text-left text-[12px] font-semibold ${label}`}
      >
        <span>Break</span>
        <span className={muted}>{open ? "Hide" : "Show"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <label className={`flex items-center justify-between gap-2 text-[11px] ${muted}`}>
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
            <p className={`px-1 py-1 text-[12px] ${empty}`}>
              {isToday ? "Nobody on break" : "No breaks this day"}
            </p>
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
