"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import { publicDisplayName } from "@/lib/display-name";
import { PageHeader } from "@/components/ui/PageHeader";
import { Table, TBody, Td, Th, THead } from "@/components/ui/Table";
import { Input } from "@/components/ui/Field";
import { Modal } from "@/components/Modal";
import { formatMinutes } from "@/components/presence/AssistantStatusProvider";

type Period = "today" | "week" | "month" | "all" | "custom";

type Person = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  role: string;
  clocked_in: boolean;
  work_status: string;
  /** Groups clocked into during the selected period. */
  clocked_rooms: string[] | null;
  /** Groups currently clocked into. */
  active_rooms: string[] | null;
  active_room_count: number | null;
  last_clock_at: string | null;
};

type StatusTotals = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  role: string;
  working_minutes: number;
  break_minutes: number;
  off_work_minutes: number;
};

type HourRow = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  period_work_seconds: number;
  week_counted_seconds: number;
  goal_minutes: number | null;
  goal_start_dow: number | null;
  goal_end_dow: number | null;
  break_day: string;
  break_used_seconds: number;
  break_limit_minutes: number | null;
};

const DOW: { id: number; label: string }[] = [
  { id: 1, label: "Mon" },
  { id: 2, label: "Tue" },
  { id: 3, label: "Wed" },
  { id: 4, label: "Thu" },
  { id: 5, label: "Fri" },
  { id: 6, label: "Sat" },
  { id: 7, label: "Sun" },
];

function formatSeconds(total: number): string {
  const n = Math.max(0, Math.floor(total || 0));
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  if (h && m && s) return `${h}h ${m}m ${s}s`;
  if (h && m) return `${h}h ${m}m`;
  if (h && s) return `${h}h ${s}s`;
  if (h) return `${h}h`;
  if (m && s) return `${m}m ${s}s`;
  if (m) return `${m}m`;
  return `${s}s`;
}

function dowLabel(id: number | null): string {
  return DOW.find((d) => d.id === id)?.label ?? "";
}

/** Calendar date in Europe/Tirane, midnight to midnight. */
function tiraneCalendarDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Tirane",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function HourSummary({ row }: { row: HourRow }) {
  const goal = row.goal_minutes;
  const counted = row.week_counted_seconds;
  const pct =
    goal != null && goal > 0 ? Math.round((counted / (goal * 60)) * 100) : null;
  const remaining = goal == null ? null : goal * 60 - counted;
  const breakLeft =
    row.break_limit_minutes == null
      ? null
      : row.break_limit_minutes * 60 - row.break_used_seconds;
  const breakOver = breakLeft != null && breakLeft < 0;
  return (
    <div className="mt-1 space-y-0.5 text-[12px] leading-snug text-muted">
      <p>
        <span className="font-medium text-ink">Clock </span>
        {formatSeconds(row.period_work_seconds)}
      </p>
      <p>
        <span className="font-medium text-ink">This week </span>
        {formatSeconds(counted)}
        {goal != null && (
          <>
            {" / "}
            {formatSeconds(goal * 60)}
            {row.goal_start_dow != null && row.goal_end_dow != null
              ? ` (${dowLabel(row.goal_start_dow)}–${dowLabel(row.goal_end_dow)})`
              : ""}
            {" · "}
            {remaining != null && remaining < 0
              ? `Over by ${formatSeconds(-remaining)}`
              : `${formatSeconds(remaining ?? 0)} left`}
            {pct != null ? ` · ${pct}%` : ""}
          </>
        )}
      </p>
      <p className={breakOver ? "font-semibold text-red-700 dark:text-red-300" : ""}>
        <span className={breakOver ? "" : "font-medium text-ink"}>
          Break {row.break_day}{" "}
        </span>
        {formatSeconds(row.break_used_seconds)}
        {row.break_limit_minutes != null && (
          <>
            {" / "}
            {formatSeconds(row.break_limit_minutes * 60)}
            {" · "}
            {breakOver
              ? `Over by ${formatSeconds(-(breakLeft ?? 0))}`
              : `${formatSeconds(breakLeft ?? 0)} left`}
          </>
        )}
      </p>
    </div>
  );
}

/**
 * Shift day in Europe/Tirane: noon starts a new day, matching private.shift_day.
 * Before noon, the custom date is the previous Tirane calendar day.
 */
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

const PERIODS: { id: Period; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "all", label: "All time" },
  { id: "custom", label: "Custom date" },
];

function workLabel(status: string): string {
  if (status === "working") return "Working";
  if (status === "break") return "Break";
  return "Off Work";
}

function roleLabel(role: string): string {
  return role.replace("_", " ");
}

function PeriodFilters({
  period,
  day,
  onPeriod,
  onDay,
}: {
  period: Period;
  day: string;
  onPeriod: (p: Period) => void;
  onDay: (d: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-2">
      <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {PERIODS.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-pressed={period === p.id}
            onClick={() => onPeriod(p.id)}
            className={`h-8 shrink-0 rounded-lg px-3 text-[12px] font-semibold ${
              period === p.id
                ? "bg-brand-600 text-white"
                : "bg-mist text-muted hover:text-ink"
            }`}
          >
            {p.label}
          </button>
        ))}
      </div>
      {period === "custom" && (
        <Input
          type="date"
          value={day}
          aria-label="Custom date"
          onChange={(e) => onDay(e.target.value)}
          className="h-8 w-full max-w-[12rem] py-1 sm:w-auto"
        />
      )}
    </div>
  );
}

function RoomsCell({
  rooms,
  onShowMore,
}: {
  rooms: string[];
  onShowMore: () => void;
}) {
  if (rooms.length === 0) return <span className="text-muted">—</span>;
  if (rooms.length <= 2) {
    return <span>{rooms.join(", ")}</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-x-1 gap-y-0.5">
      <span>{rooms.slice(0, 2).join(", ")}</span>
      <button
        type="button"
        onClick={onShowMore}
        className="text-[12px] font-semibold text-brand-700 hover:underline dark:text-brand-300"
      >
        Click here to show more
      </button>
    </span>
  );
}

function TimeStat({
  label,
  value,
}: {
  label: string;
  value: string;
}) {
  return (
    <div className="rounded-lg bg-mist px-2.5 py-2">
      <p className="text-[10px] font-medium uppercase tracking-wide text-muted">
        {label}
      </p>
      <p className="mt-0.5 text-[14px] font-semibold tabular-nums text-ink">
        {value}
      </p>
    </div>
  );
}

export function ClockStatusBoard() {
  const supabase = useMemo(() => createClient(), []);
  const [period, setPeriod] = useState<Period>("today");
  const [day, setDay] = useState(() => tiraneShiftDay());
  const [people, setPeople] = useState<Person[]>([]);
  const [hours, setHours] = useState<Map<string, HourRow>>(() => new Map());
  const [editing, setEditing] = useState<HourRow | null>(null);
  const [goalStart, setGoalStart] = useState(1);
  const [goalEnd, setGoalEnd] = useState(5);
  const [goalHours, setGoalHours] = useState("40");
  const [breakDay, setBreakDay] = useState(() => tiraneCalendarDay());
  const [breakMinutes, setBreakMinutes] = useState("65");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [worked, setWorked] = useState<Map<string, number>>(() => new Map());
  const [totals, setTotals] = useState<StatusTotals[]>([]);
  const [totalsOpen, setTotalsOpen] = useState(false);
  const [totalsPeriod, setTotalsPeriod] = useState<Period>("today");
  const [totalsDay, setTotalsDay] = useState(() => tiraneShiftDay());
  const [error, setError] = useState<string | null>(null);
  const [totalsError, setTotalsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [totalsLoading, setTotalsLoading] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [moreFor, setMoreFor] = useState<Person | null>(null);

  const exportQuery = useMemo(() => {
    const q = new URLSearchParams({ period: totalsPeriod });
    if (totalsPeriod === "custom") q.set("day", totalsDay);
    return q.toString();
  }, [totalsPeriod, totalsDay]);

  const hoursExportQuery = useMemo(() => {
    const q = new URLSearchParams({ period });
    if (period === "custom") q.set("day", day);
    return q.toString();
  }, [period, day]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const args = {
      p_period: period,
      p_day: period === "custom" ? day : null,
    };
    await supabase.rpc("sweep_stale_clocks");
    const [clockRes, totalsRes, hourRes] = await Promise.all([
      supabase.rpc("list_staff_clock", args),
      supabase.rpc("list_staff_status_totals", args),
      supabase.rpc("list_assistant_hour_board", args),
    ]);
    if (clockRes.error) setError(clockRes.error.message);
    else if (totalsRes.error) setError(totalsRes.error.message);
    else if (hourRes.error) setError(hourRes.error.message);
    setPeople((clockRes.data ?? []) as Person[]);
    const minutes = new Map<string, number>();
    for (const row of (totalsRes.data ?? []) as StatusTotals[]) {
      minutes.set(row.user_id, row.working_minutes);
    }
    setWorked(minutes);
    const nextHours = new Map<string, HourRow>();
    for (const row of (hourRes.data ?? []) as HourRow[]) {
      nextHours.set(row.user_id, row);
    }
    setHours(nextHours);
    setLoading(false);
  }, [supabase, period, day]);

  const loadTotals = useCallback(async () => {
    setTotalsLoading(true);
    setTotalsError(null);
    const { data, error: rpcError } = await supabase.rpc(
      "list_staff_status_totals",
      {
        p_period: totalsPeriod,
        p_day: totalsPeriod === "custom" ? totalsDay : null,
      }
    );
    if (rpcError) setTotalsError(rpcError.message);
    setTotals((data ?? []) as StatusTotals[]);
    setTotalsLoading(false);
  }, [supabase, totalsPeriod, totalsDay]);

  const clearTotals = useCallback(async () => {
    const label =
      PERIODS.find((p) => p.id === totalsPeriod)?.label ?? totalsPeriod;
    const ok = window.confirm(
      `Clear all Working / Break time for ${label}${
        totalsPeriod === "custom" ? ` (${totalsDay})` : ""
      }? This cannot be undone.`
    );
    if (!ok) return;
    setClearing(true);
    setTotalsError(null);
    const { error: rpcError } = await supabase.rpc("clear_staff_status_totals", {
      p_period: totalsPeriod,
      p_day: totalsPeriod === "custom" ? totalsDay : null,
    });
    if (rpcError) setTotalsError(rpcError.message);
    else await loadTotals();
    setClearing(false);
  }, [supabase, totalsPeriod, totalsDay, loadTotals]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!totalsOpen) return;
    void loadTotals();
  }, [totalsOpen, loadTotals]);

  useEffect(() => {
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    void (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase
        .channel("staff-clock-board")
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "staff_clock" },
          () => {
            void load();
          },
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "assistant_work_status" },
          () => {
            void load();
          },
        )
        .subscribe();
    })();
    const id = window.setInterval(() => {
      void load();
      if (totalsOpen) void loadTotals();
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [load, loadTotals, totalsOpen, supabase]);

  function workedLabel(userId: string): string {
    return formatMinutes(worked.get(userId) ?? 0);
  }

  function openHours(row: HourRow) {
    setEditing(row);
    setGoalStart(row.goal_start_dow ?? 1);
    setGoalEnd(row.goal_end_dow ?? 5);
    setGoalHours(row.goal_minutes == null ? "40" : String(row.goal_minutes / 60));
    setBreakDay(row.break_day || tiraneCalendarDay());
    setBreakMinutes(
      row.break_limit_minutes == null ? "65" : String(row.break_limit_minutes),
    );
    setFormError(null);
  }

  async function saveGoal() {
    if (!editing) return;
    setSaving(true);
    setFormError(null);
    const { error: rpcError } = await supabase.rpc("set_assistant_week_goal", {
      p_user: editing.user_id,
      p_start_dow: goalStart,
      p_end_dow: goalEnd,
      p_hours: Number(goalHours),
    });
    setSaving(false);
    if (rpcError) {
      setFormError(rpcError.message);
      return;
    }
    await load();
  }

  async function removeGoal() {
    if (!editing) return;
    setSaving(true);
    setFormError(null);
    const { error: rpcError } = await supabase.rpc("clear_assistant_week_goal", {
      p_user: editing.user_id,
    });
    setSaving(false);
    if (rpcError) {
      setFormError(rpcError.message);
      return;
    }
    await load();
  }

  async function saveBreakLimit() {
    if (!editing) return;
    setSaving(true);
    setFormError(null);
    const { error: rpcError } = await supabase.rpc("set_assistant_break_limit", {
      p_user: editing.user_id,
      p_day: breakDay,
      p_minutes: Number(breakMinutes),
    });
    setSaving(false);
    if (rpcError) {
      setFormError(rpcError.message);
      return;
    }
    await load();
  }

  async function removeBreakLimit() {
    if (!editing) return;
    setSaving(true);
    setFormError(null);
    const { error: rpcError } = await supabase.rpc("clear_assistant_break_limit", {
      p_user: editing.user_id,
      p_day: breakDay,
    });
    setSaving(false);
    if (rpcError) {
      setFormError(rpcError.message);
      return;
    }
    await load();
  }

  return (
    <div className="h-full overflow-y-auto pb-[max(1rem,env(safe-area-inset-bottom))]">
      <PageHeader
        title="Clock"
        subtitle="Assistants and managers: work status and time spent working."
      />

      <div className="flex flex-col gap-3 border-b border-line px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
        <PeriodFilters
          period={period}
          day={day}
          onPeriod={setPeriod}
          onDay={setDay}
        />
        <div className="flex w-full shrink-0 gap-2 sm:w-auto">
          <a
            href={`/api/clock/hours-export?${hoursExportQuery}`}
            className="inline-flex h-10 flex-1 items-center justify-center rounded-xl bg-mist px-4 text-[13px] font-semibold text-ink hover:bg-line sm:h-8 sm:flex-none sm:rounded-lg sm:px-3 sm:text-[12px]"
          >
            Hours Excel
          </a>
          <button
            type="button"
            onClick={() => setTotalsOpen(true)}
            className="h-10 flex-1 shrink-0 rounded-xl bg-brand-600 px-4 text-[13px] font-semibold text-white hover:bg-brand-700 sm:h-8 sm:flex-none sm:rounded-lg sm:px-3 sm:text-[12px]"
          >
            Time worked
          </button>
        </div>
      </div>

      {error && (
        <p className="px-4 pt-3 text-sm text-red-700 dark:text-red-400">{error}</p>
      )}
      {loading && <p className="px-4 pt-3 text-[13px] text-muted">Loading…</p>}

      {/* Mobile roster cards */}
      <div className="space-y-2 px-4 py-3 sm:hidden">
        {people.map((p) => {
          const rooms = p.clocked_rooms ?? [];
          return (
            <div
              key={p.user_id}
              className="rounded-2xl border border-line bg-paper p-3"
            >
              <div className="min-w-0">
                <p className="truncate text-[15px] font-semibold text-ink">
                  {publicDisplayName({
                    full_name: p.full_name,
                    public_name: p.public_name,
                  })}
                </p>
                <p className="capitalize text-[12px] text-muted">
                  {roleLabel(p.role)}
                </p>
                {hours.get(p.user_id) && (
                  <>
                    <HourSummary row={hours.get(p.user_id)!} />
                    <button
                      type="button"
                      onClick={() => openHours(hours.get(p.user_id)!)}
                      className="mt-1 text-[12px] font-semibold text-brand-700 hover:underline dark:text-brand-300"
                    >
                      Set goal and break
                    </button>
                  </>
                )}
              </div>
              <p className="mt-1 text-[14px] font-semibold tabular-nums text-ink">
                {workedLabel(p.user_id)}
                <span className="ml-1 text-[12px] font-medium text-muted">worked</span>
              </p>
              <div className="mt-2 space-y-1 text-[13px]">
                <p className="text-ink">{workLabel(p.work_status)}</p>
                <p className="min-w-0 text-muted">
                  <span className="font-medium text-ink-soft">Now: </span>
                  <RoomsCell
                    rooms={p.active_rooms ?? []}
                    onShowMore={() => setMoreFor(p)}
                  />
                </p>
                <p className="min-w-0 text-muted">
                  <span className="font-medium text-ink-soft">Period: </span>
                  <RoomsCell
                    rooms={rooms}
                    onShowMore={() => setMoreFor(p)}
                  />
                </p>
              </div>
            </div>
          );
        })}
        {!loading && people.length === 0 && (
          <p className="py-8 text-center text-[13px] text-muted">
            No assistants or managers.
          </p>
        )}
      </div>

      {/* Desktop roster table */}
      <div className="hidden sm:block">
        <Table>
          <THead>
            <Th>Name</Th>
            <Th>Role</Th>
            <Th>Worked</Th>
            <Th>Work</Th>
            <Th>In now</Th>
            <Th>Period groups</Th>
          </THead>
          <TBody>
            {people.map((p) => {
              const rooms = p.clocked_rooms ?? [];
              return (
                <tr key={p.user_id}>
                  <Td>
                    {publicDisplayName({
                      full_name: p.full_name,
                      public_name: p.public_name,
                    })}
                    {hours.get(p.user_id) && (
                      <>
                        <HourSummary row={hours.get(p.user_id)!} />
                        <button
                          type="button"
                          onClick={() => openHours(hours.get(p.user_id)!)}
                          className="mt-1 text-[12px] font-semibold text-brand-700 hover:underline dark:text-brand-300"
                        >
                          Set goal and break
                        </button>
                      </>
                    )}
                  </Td>
                  <Td className="capitalize text-muted">
                    {roleLabel(p.role)}
                  </Td>
                  <Td className="font-medium tabular-nums">
                    {workedLabel(p.user_id)}
                  </Td>
                  <Td>{workLabel(p.work_status)}</Td>
                  <Td>
                    <RoomsCell
                      rooms={p.active_rooms ?? []}
                      onShowMore={() => setMoreFor(p)}
                    />
                  </Td>
                  <Td>
                    <RoomsCell
                      rooms={rooms}
                      onShowMore={() => setMoreFor(p)}
                    />
                  </Td>
                </tr>
              );
            })}
            {!loading && people.length === 0 && (
              <tr>
                <Td className="py-6 text-center text-muted">
                  No assistants or managers.
                </Td>
                <Td />
                <Td />
                <Td />
                <Td />
                <Td />
              </tr>
            )}
          </TBody>
        </Table>
      </div>

      <Modal
        title="Time worked"
        open={totalsOpen}
        onClose={() => setTotalsOpen(false)}
        wide
      >
        <div className="space-y-3">
          <PeriodFilters
            period={totalsPeriod}
            day={totalsDay}
            onPeriod={setTotalsPeriod}
            onDay={setTotalsDay}
          />
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={`/api/clock/export?${exportQuery}`}
              download
              className="inline-flex h-9 flex-1 items-center justify-center rounded-full bg-brand-600 px-3 text-[12px] font-semibold text-white hover:bg-brand-700 sm:h-8 sm:flex-none"
            >
              Excel
            </a>
            <a
              href={`/api/clock/export?${exportQuery}&format=csv`}
              download
              className="inline-flex h-9 flex-1 items-center justify-center rounded-full bg-mist px-3 text-[12px] font-semibold text-ink hover:bg-line sm:h-8 sm:flex-none"
            >
              CSV
            </a>
            <button
              type="button"
              disabled={clearing}
              onClick={() => void clearTotals()}
              className="inline-flex h-9 w-full items-center justify-center rounded-full border border-red-200 bg-red-50 px-3 text-[12px] font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 sm:h-8 sm:w-auto dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300 dark:hover:bg-red-950/60"
            >
              {clearing ? "Clearing…" : "Clear period"}
            </button>
          </div>
          {totalsError && (
            <p className="text-sm text-red-700 dark:text-red-400">{totalsError}</p>
          )}
          {totalsLoading && (
            <p className="text-[13px] text-muted">Loading…</p>
          )}

          {/* Mobile time cards */}
          <div className="space-y-2 sm:hidden">
            {totals.map((r) => (
              <div
                key={r.user_id}
                className="rounded-2xl border border-line bg-paper p-3"
              >
                <p className="truncate text-[15px] font-semibold text-ink">
                  {r.full_name}
                </p>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <TimeStat
                    label="Ne Pune"
                    value={formatMinutes(r.working_minutes)}
                  />
                  <TimeStat
                    label="Ne pushim"
                    value={formatMinutes(r.break_minutes)}
                  />
                </div>
              </div>
            ))}
            {!totalsLoading && totals.length === 0 && (
              <p className="py-6 text-center text-[13px] text-muted">
                No assistants or managers.
              </p>
            )}
          </div>

          {/* Desktop time table */}
          <div className="hidden overflow-x-auto sm:block">
            <Table>
              <THead>
                <Th>Emer Mbiemer</Th>
                <Th>Ne Pune</Th>
                <Th>Ne pushim</Th>
              </THead>
              <TBody>
                {totals.map((r) => (
                  <tr key={r.user_id}>
                    <Td>{r.full_name}</Td>
                    <Td className="tabular-nums">
                      {formatMinutes(r.working_minutes)}
                    </Td>
                    <Td className="tabular-nums">
                      {formatMinutes(r.break_minutes)}
                    </Td>
                  </tr>
                ))}
                {!totalsLoading && totals.length === 0 && (
                  <tr>
                    <Td className="py-6 text-center text-muted">
                      No assistants or managers.
                    </Td>
                    <Td />
                    <Td />
                  </tr>
                )}
              </TBody>
            </Table>
          </div>
        </div>
      </Modal>

      <Modal
        title={
          editing
            ? `${publicDisplayName({
                full_name: editing.full_name,
                public_name: editing.public_name,
              })} — goal and break`
            : "Goal and break"
        }
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
      >
        <div className="space-y-4">
          {formError && (
            <p className="text-sm text-red-700 dark:text-red-400">{formError}</p>
          )}
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-ink">Weekly goal</p>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Goal start day"
                value={goalStart}
                onChange={(e) => setGoalStart(Number(e.target.value))}
                className="h-9 rounded-lg border border-line bg-paper px-2 text-[13px]"
              >
                {DOW.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label}
                  </option>
                ))}
              </select>
              <span className="text-[13px] text-muted">to</span>
              <select
                aria-label="Goal end day"
                value={goalEnd}
                onChange={(e) => setGoalEnd(Number(e.target.value))}
                className="h-9 rounded-lg border border-line bg-paper px-2 text-[13px]"
              >
                {DOW.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.label}
                  </option>
                ))}
              </select>
              <Input
                type="number"
                min={0}
                step="0.25"
                aria-label="Goal hours"
                value={goalHours}
                onChange={(e) => setGoalHours(e.target.value)}
                className="h-9 w-24"
              />
              <span className="text-[13px] text-muted">hours</span>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => void saveGoal()}
                className="h-9 rounded-full bg-brand-600 px-3 text-[12px] font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
              >
                Save goal
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void removeGoal()}
                className="h-9 rounded-full bg-mist px-3 text-[12px] font-semibold text-ink hover:bg-line disabled:opacity-50"
              >
                Remove goal
              </button>
            </div>
          </div>
          <div className="space-y-2">
            <p className="text-[13px] font-medium text-ink">Break limit for one day</p>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="date"
                aria-label="Break limit day"
                value={breakDay}
                onChange={(e) => setBreakDay(e.target.value)}
                className="h-9 w-40"
              />
              <Input
                type="number"
                min={0}
                step={1}
                aria-label="Break limit minutes"
                value={breakMinutes}
                onChange={(e) => setBreakMinutes(e.target.value)}
                className="h-9 w-24"
              />
              <span className="text-[13px] text-muted">minutes</span>
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => void saveBreakLimit()}
                className="h-9 rounded-full bg-brand-600 px-3 text-[12px] font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
              >
                Save limit
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void removeBreakLimit()}
                className="h-9 rounded-full bg-mist px-3 text-[12px] font-semibold text-ink hover:bg-line disabled:opacity-50"
              >
                Remove limit
              </button>
            </div>
          </div>
        </div>
      </Modal>

      <Modal
        title={
          moreFor
            ? `${publicDisplayName({
                full_name: moreFor.full_name,
                public_name: moreFor.public_name,
              })} — groups`
            : "Groups"
        }
        open={Boolean(moreFor)}
        onClose={() => setMoreFor(null)}
      >
        <p className="mb-1 text-[13px] font-medium text-ink">In now</p>
        <ul className="mb-3 space-y-1">
          {(moreFor?.active_rooms ?? []).length === 0 ? (
            <li className="text-[13px] text-muted">None</li>
          ) : (
            (moreFor?.active_rooms ?? []).map((name) => (
              <li key={`active-${name}`} className="text-[14px] text-ink">
                {name}
              </li>
            ))
          )}
        </ul>
        <p className="mb-2 text-[13px] font-medium text-ink">
          Clocked into in this period
        </p>
        <ul className="space-y-1">
          {(moreFor?.clocked_rooms ?? []).length === 0 ? (
            <li className="text-[13px] text-muted">None</li>
          ) : (
            (moreFor?.clocked_rooms ?? []).map((name) => (
              <li
                key={name}
                className="rounded-lg border border-line px-3 py-2 text-[14px] text-ink"
              >
                {name}
              </li>
            ))
          )}
        </ul>
      </Modal>
    </div>
  );
}
