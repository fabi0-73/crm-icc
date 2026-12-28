"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createClient } from "@/lib/supabase/client";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import { publicDisplayName } from "@/lib/display-name";
import { Input } from "@/components/ui/Field";
import { Modal } from "@/components/Modal";
import { formatMinutes } from "@/components/presence/AssistantStatusProvider";

type Period = "today" | "week" | "month" | "all" | "custom";
type StatusFilter = "all" | "working" | "off_work";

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

type BreakRuleRow = {
  user_id: string;
  main_status: string;
  can_break: boolean;
  break_kind: string | null;
  remaining_break_seconds: number | null;
  break_used_seconds: number;
  effective_cap_minutes: number | null;
  cooldown_left_seconds: number;
  work_to_main_seconds: number;
  main_window_left_seconds: number | null;
  standing_end_time: string | null;
  override_end_time: string | null;
  override_day: string | null;
  shift_ends_at: string | null;
  message: string | null;
};

/** Break minutes for whole day work hours (4–16). Matches private.break_minutes_for_work_hours. */
const BREAK_MINUTES_BY_HOURS: Record<number, number> = {
  4: 35,
  5: 40,
  6: 50,
  7: 55,
  8: 65,
  9: 75,
  10: 80,
  11: 90,
  12: 100,
  13: 110,
  14: 120,
  15: 125,
  16: 130,
};

const PERIODS: { id: Period; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "week", label: "Week" },
  { id: "month", label: "Month" },
  { id: "all", label: "All time" },
  { id: "custom", label: "Custom" },
];

const ROW_GRID =
  "minmax(190px,1.3fr) 104px 90px minmax(150px,1fr) minmax(210px,1.3fr) minmax(130px,1fr) 150px";

const C = {
  page: "#14171f",
  panel: "#1b1f29",
  header: "#171a23",
  border: "#2a3040",
  rowBorder: "#262b38",
  btnBorder: "#3a4256",
  text: "#e8ecf2",
  secondary: "#c3cad6",
  muted: "#98a2b3",
  teal: "#2bb5c4",
  tealInk: "#06242a",
  chipBg: "#12353b",
  working: "#4ade80",
  workingBg: "#12331f",
  workingBorder: "#1f5a36",
  amber: "#f5a524",
  offBg: "#232938",
  offText: "#b4bccb",
  track: "#2a3040",
} as const;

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

/** Compact hours/minutes for Today / Week cells (no seconds). */
function formatHmFromSeconds(total: number): string {
  const n = Math.max(0, Math.floor(total || 0));
  const m = Math.floor(n / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

/** Calendar date in America/New_York (Eastern), midnight to midnight. */
function easternCalendarDay(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function workLabel(status: string): string {
  if (status === "working") return "Working";
  if (status === "break") return "Break";
  return "Off work";
}

function roleLabel(role: string): string {
  return role.replace("_", " ");
}

function isOffWork(status: string): boolean {
  return status !== "working" && status !== "break";
}

function StatusPill({ status }: { status: string }) {
  const working = status === "working";
  const onBreak = status === "break";
  return (
    <span
      className="inline-flex h-6 max-w-full items-center truncate rounded-full border px-2.5 text-[11px] font-semibold"
      style={
        working
          ? {
              background: C.workingBg,
              borderColor: C.workingBorder,
              color: C.working,
            }
          : onBreak
            ? {
                background: "#2a2214",
                borderColor: "#6b4a14",
                color: C.amber,
              }
            : {
                background: C.offBg,
                borderColor: C.btnBorder,
                color: C.offText,
              }
      }
    >
      {workLabel(status)}
    </span>
  );
}

function ProgressBar({
  pct,
  color,
}: {
  pct: number;
  color: string;
}) {
  const width = Math.max(0, Math.min(100, pct));
  return (
    <div
      className="mt-1 h-[5px] w-full overflow-hidden rounded-full"
      style={{ background: C.track }}
      aria-hidden
    >
      <div
        className="h-full rounded-full transition-[width] duration-300"
        style={{ width: `${width}%`, background: color }}
      />
    </div>
  );
}

function Chevron({ open }: { open: boolean }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden
      className="shrink-0 transition-transform duration-200"
      style={{
        transform: open ? "rotate(90deg)" : "rotate(0deg)",
        color: C.muted,
      }}
    >
      <path
        d="M5 2.5L9.5 7L5 11.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function breakRowSummary(rules: BreakRuleRow | null | undefined): string {
  if (!rules || rules.main_status === "none" || rules.main_status === "no_shift") {
    return "No shift set";
  }
  if (rules.main_status === "pending") {
    return `Main break in ${formatSeconds(rules.work_to_main_seconds)}`;
  }
  if (rules.main_status === "available") {
    return rules.main_window_left_seconds != null
      ? `Main open · ${formatSeconds(rules.main_window_left_seconds)} left`
      : "Main break open";
  }
  if (rules.main_status === "taken") return "Main break taken";
  if (rules.main_status === "missed") return "Main missed · leftover OK";
  return "No shift set";
}

function mainBreakDetail(rules: BreakRuleRow | null | undefined): {
  value: string;
  note: string;
} {
  if (!rules || rules.main_status === "none" || rules.main_status === "no_shift") {
    return {
      value: "No shift",
      note: rules?.message || "Clock in before taking a break",
    };
  }
  if (rules.main_status === "pending") {
    return {
      value: `${formatSeconds(rules.work_to_main_seconds)} to main`,
      note: rules.message || "Main break after 2 hours of work",
    };
  }
  if (rules.main_status === "available") {
    return {
      value:
        rules.main_window_left_seconds != null
          ? `Open · ${formatSeconds(rules.main_window_left_seconds)} left`
          : "Open",
      note: rules.message || "Main break window is open",
    };
  }
  if (rules.main_status === "taken") {
    return {
      value: "Taken",
      note: rules.message || "Main break already used",
    };
  }
  if (rules.main_status === "missed") {
    return {
      value: "Missed · leftover available",
      note: rules.message || "Unused main minutes stay available",
    };
  }
  return {
    value: "No shift",
    note: rules.message || "Clock in before taking a break",
  };
}

function focusRing(extra = ""): string {
  return `focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2bb5c4] ${extra}`;
}

function PeriodFilters({
  period,
  dayFrom,
  dayTo,
  onPeriod,
  onDayFrom,
  onDayTo,
}: {
  period: Period;
  dayFrom: string;
  dayTo: string;
  onPeriod: (p: Period) => void;
  onDayFrom: (d: string) => void;
  onDayTo: (d: string) => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <div
        className="inline-flex flex-wrap gap-1 rounded-[10px] border p-1"
        style={{ borderColor: C.border, background: C.panel }}
        role="group"
        aria-label="Period"
      >
        {PERIODS.map((p) => {
          const active = period === p.id;
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={active}
              onClick={() => onPeriod(p.id)}
              className={`h-9 shrink-0 rounded-lg px-3 text-[12px] font-semibold ${focusRing()}`}
              style={
                active
                  ? { background: C.teal, color: C.tealInk }
                  : { background: "transparent", color: C.secondary }
              }
            >
              {p.label}
            </button>
          );
        })}
      </div>
      {period === "custom" && (
        <div className="flex flex-wrap items-center gap-2">
          <Input
            type="date"
            value={dayFrom}
            aria-label="Start date"
            onChange={(e) => onDayFrom(e.target.value)}
            className="h-9 w-full max-w-[12rem] border-[#3a4256] bg-[#1b1f29] text-[#e8ecf2] sm:w-auto"
          />
          <span className="text-[12px]" style={{ color: C.muted }}>
            to
          </span>
          <Input
            type="date"
            value={dayTo}
            aria-label="End date"
            onChange={(e) => onDayTo(e.target.value)}
            className="h-9 w-full max-w-[12rem] border-[#3a4256] bg-[#1b1f29] text-[#e8ecf2] sm:w-auto"
          />
        </div>
      )}
    </div>
  );
}

function DetailCell({
  label,
  value,
  note,
}: {
  label: string;
  value: string;
  note?: string;
}) {
  return (
    <div className="min-w-0">
      <p
        className="text-[11px] font-semibold uppercase tracking-[0.06em]"
        style={{ color: C.muted }}
      >
        {label}
      </p>
      <p
        className="mt-1 truncate text-[14px] font-semibold tabular-nums"
        style={{ color: C.text }}
        title={value}
      >
        {value}
      </p>
      {note ? (
        <p
          className="mt-0.5 truncate text-[12px]"
          style={{ color: C.secondary }}
          title={note}
        >
          {note}
        </p>
      ) : null}
    </div>
  );
}

function SummaryCard({
  label,
  value,
  valueColor,
}: {
  label: string;
  value: string;
  valueColor?: string;
}) {
  return (
    <div
      className="rounded-[12px] border px-4 py-3"
      style={{ background: C.panel, borderColor: C.border }}
    >
      <p className="text-[12px]" style={{ color: C.muted }}>
        {label}
      </p>
      <p
        className="mt-1 text-[22px] font-bold tabular-nums leading-none md:text-[24px]"
        style={{ color: valueColor ?? C.text }}
      >
        {value}
      </p>
    </div>
  );
}

type PersonMetrics = {
  name: string;
  todayLabel: string;
  dayGoalText: string;
  dayGoalPct: number;
  breakSummary: string;
  breakBudgetLabel: string;
  breakUsedLabel: string;
  breakPct: number;
  activeRooms: string[];
  periodRooms: string[];
  inNowLabel: string;
  main: { value: string; note: string };
  remain: string;
  remainNote?: string;
  cool: string;
};

function buildPersonMetrics(
  p: Person,
  hour: HourRow | undefined,
  rules: BreakRuleRow | null,
  workedFallback: string,
): PersonMetrics {
  const name = publicDisplayName({
    full_name: p.full_name,
    public_name: p.public_name,
  });
  const rawToday = hour
    ? formatHmFromSeconds(hour.period_work_seconds)
    : workedFallback;
  const todayLabel = rawToday === "0s" ? "0m" : rawToday;
  const goalSecs =
    hour?.goal_minutes != null && hour.goal_minutes > 0
      ? hour.goal_minutes * 60
      : 8 * 3600;
  const daySecs = hour?.week_counted_seconds ?? 0;
  const dayGoalPct = goalSecs > 0 ? (daySecs / goalSecs) * 100 : 0;
  const dayGoalText = `${formatHmFromSeconds(daySecs)} / ${formatHmFromSeconds(goalSecs)}`;
  const breakCapSecs =
    hour?.break_limit_minutes != null
      ? hour.break_limit_minutes * 60
      : rules?.effective_cap_minutes != null
        ? rules.effective_cap_minutes * 60
        : null;
  const breakUsed =
    hour?.break_used_seconds ?? rules?.break_used_seconds ?? 0;
  const breakPct =
    breakCapSecs != null && breakCapSecs > 0
      ? (breakUsed / breakCapSecs) * 100
      : 0;
  const breakBudgetLabel =
    breakCapSecs != null
      ? `${formatSeconds(breakUsed)} / ${formatSeconds(breakCapSecs)}`
      : formatSeconds(breakUsed);
  const breakUsedLabel =
    breakCapSecs != null
      ? `${formatSeconds(breakUsed)} / ${formatSeconds(breakCapSecs)} used`
      : `${formatSeconds(breakUsed)} used`;
  const activeRooms = p.active_rooms ?? [];
  const periodRooms = p.clocked_rooms ?? [];
  const remain =
    rules == null || rules.remaining_break_seconds == null
      ? "—"
      : formatSeconds(rules.remaining_break_seconds);
  const cool =
    rules && (rules.cooldown_left_seconds ?? 0) > 0
      ? formatSeconds(rules.cooldown_left_seconds)
      : "None";
  const remainNote =
    hour != null
      ? `Used ${formatSeconds(hour.break_used_seconds)}${
          hour.break_limit_minutes != null
            ? ` / ${formatSeconds(hour.break_limit_minutes * 60)}`
            : ""
        } · ${hour.break_day}`
      : rules
        ? `Used ${formatSeconds(rules.break_used_seconds)}`
        : undefined;

  return {
    name,
    todayLabel,
    dayGoalText,
    dayGoalPct,
    breakSummary: breakRowSummary(rules),
    breakBudgetLabel,
    breakUsedLabel,
    breakPct,
    activeRooms,
    periodRooms,
    inNowLabel: activeRooms[0] ?? "—",
    main: mainBreakDetail(rules),
    remain,
    remainNote,
    cool,
  };
}

export function ClockStatusBoard() {
  const supabase = useMemo(() => createClient(), []);
  const [period, setPeriod] = useState<Period>("today");
  const [dayFrom, setDayFrom] = useState(() => easternCalendarDay());
  const [dayTo, setDayTo] = useState(() => easternCalendarDay());
  const [people, setPeople] = useState<Person[]>([]);
  const [hours, setHours] = useState<Map<string, HourRow>>(() => new Map());
  const [breakRules, setBreakRules] = useState<Map<string, BreakRuleRow>>(
    () => new Map(),
  );
  const [editing, setEditing] = useState<HourRow | null>(null);
  const [workHoursDay, setWorkHoursDay] = useState(() => easternCalendarDay());
  const [workHours, setWorkHours] = useState("8");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkSelected, setBulkSelected] = useState<Set<string>>(() => new Set());
  const [bulkDay, setBulkDay] = useState(() => easternCalendarDay());
  const [bulkHours, setBulkHours] = useState("8");
  const [bulkSaving, setBulkSaving] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkFilter, setBulkFilter] = useState("");
  const [resetUserId, setResetUserId] = useState("");
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const [openBreakUserId, setOpenBreakUserId] = useState("");
  const [openBreakBusy, setOpenBreakBusy] = useState(false);
  const [openBreakError, setOpenBreakError] = useState<string | null>(null);
  const [openBreakOk, setOpenBreakOk] = useState<string | null>(null);
  const [worked, setWorked] = useState<Map<string, number>>(() => new Map());
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [moreFor, setMoreFor] = useState<Person | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [expandedSeeded, setExpandedSeeded] = useState(false);

  const statusCounts = useMemo(() => {
    let working = 0;
    let onBreak = 0;
    let off = 0;
    for (const p of people) {
      if (p.work_status === "working") working += 1;
      else if (p.work_status === "break") onBreak += 1;
      else off += 1;
    }
    return { working, onBreak, off, all: people.length };
  }, [people]);

  const totalWorkedMinutes = useMemo(() => {
    let sum = 0;
    for (const mins of worked.values()) sum += mins;
    return sum;
  }, [worked]);

  const sortedPeople = useMemo(() => {
    const copy = [...people];
    copy.sort((a, b) => {
      const rank = (s: string) =>
        s === "working" ? 0 : s === "break" ? 1 : 2;
      const d = rank(a.work_status) - rank(b.work_status);
      if (d !== 0) return d;
      return publicDisplayName({
        full_name: a.full_name,
        public_name: a.public_name,
      }).localeCompare(
        publicDisplayName({
          full_name: b.full_name,
          public_name: b.public_name,
        }),
      );
    });
    return copy;
  }, [people]);

  const visiblePeople = useMemo(() => {
    if (statusFilter === "working") {
      return sortedPeople.filter((p) => p.work_status === "working");
    }
    if (statusFilter === "off_work") {
      return sortedPeople.filter((p) => isOffWork(p.work_status));
    }
    return sortedPeople;
  }, [sortedPeople, statusFilter]);

  useEffect(() => {
    if (expandedSeeded || people.length === 0) return;
    // Desktop: expand first Working row. Mobile cards stay collapsed by default.
    const wide =
      typeof window !== "undefined" &&
      window.matchMedia("(min-width: 768px)").matches;
    if (wide) {
      const firstWorking = people.find((p) => p.work_status === "working");
      setExpandedId(firstWorking?.user_id ?? null);
    }
    setExpandedSeeded(true);
  }, [people, expandedSeeded]);

  useEffect(() => {
    if (expandedId && !visiblePeople.some((p) => p.user_id === expandedId)) {
      setExpandedId(null);
    }
  }, [visiblePeople, expandedId]);

  function toggleExpanded(userId: string) {
    setExpandedId((prev) => (prev === userId ? null : userId));
  }

  const hoursExportQuery = useMemo(() => {
    const q = new URLSearchParams({ period });
    if (period === "custom") {
      q.set("day", dayFrom);
      q.set("end", dayTo);
    }
    return q.toString();
  }, [period, dayFrom, dayTo]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const args = {
      p_period: period,
      p_day: period === "custom" ? dayFrom : null,
      p_end_day: period === "custom" ? dayTo : null,
    };
    await supabase.rpc("sweep_stale_clocks");
    const [clockRes, totalsRes, hourRes, rulesRes] = await Promise.all([
      supabase.rpc("list_staff_clock", args),
      supabase.rpc("list_staff_status_totals", args),
      supabase.rpc("list_assistant_hour_board", args),
      supabase.rpc("list_assistant_break_rules"),
    ]);
    if (clockRes.error) setError(clockRes.error.message);
    else if (totalsRes.error) setError(totalsRes.error.message);
    else if (hourRes.error) setError(hourRes.error.message);
    else if (rulesRes.error) setError(rulesRes.error.message);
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
    const nextRules = new Map<string, BreakRuleRow>();
    for (const row of (rulesRes.data ?? []) as BreakRuleRow[]) {
      nextRules.set(row.user_id, row);
    }
    setBreakRules(nextRules);
    setLoading(false);
  }, [supabase, period, dayFrom, dayTo]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    let reloadTimer: number | null = null;
    const reloadSoon = () => {
      if (reloadTimer != null) window.clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(() => {
        reloadTimer = null;
        if (!cancelled) void load();
      }, 1500);
    };
    void (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase
        .channel("staff-clock-board")
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "staff_clock" },
          reloadSoon,
        )
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "assistant_work_status" },
          reloadSoon,
        )
        .subscribe();
    })();
    const id = window.setInterval(() => {
      void load();
    }, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      if (reloadTimer != null) window.clearTimeout(reloadTimer);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [load, supabase]);

  function workedLabel(userId: string): string {
    return formatMinutes(worked.get(userId) ?? 0);
  }

  function openHours(row: HourRow) {
    setEditing(row);
    setWorkHoursDay(row.break_day || easternCalendarDay());
    setWorkHours(
      row.goal_minutes == null ? "8" : String(Math.round(row.goal_minutes / 60)),
    );
    setFormError(null);
  }

  const previewBreakMinutes =
    BREAK_MINUTES_BY_HOURS[Number(workHours)] ?? null;
  const bulkPreviewBreakMinutes =
    BREAK_MINUTES_BY_HOURS[Number(bulkHours)] ?? null;

  const bulkPeople = useMemo(() => {
    const q = bulkFilter.trim().toLowerCase();
    const list = [...people].sort((a, b) =>
      publicDisplayName({
        full_name: a.full_name,
        public_name: a.public_name,
      }).localeCompare(
        publicDisplayName({
          full_name: b.full_name,
          public_name: b.public_name,
        }),
      ),
    );
    if (!q) return list;
    return list.filter((p) => {
      const name = publicDisplayName({
        full_name: p.full_name,
        public_name: p.public_name,
      }).toLowerCase();
      return name.includes(q);
    });
  }, [people, bulkFilter]);

  function openBulkHours() {
    setBulkSelected(new Set());
    setBulkDay(easternCalendarDay());
    setBulkHours("8");
    setBulkError(null);
    setBulkFilter("");
    setBulkOpen(true);
  }

  function toggleBulkPerson(userId: string) {
    setBulkSelected((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  }

  function selectAllBulkVisible() {
    setBulkSelected((prev) => {
      const next = new Set(prev);
      for (const p of bulkPeople) next.add(p.user_id);
      return next;
    });
  }

  function clearBulkSelection() {
    setBulkSelected(new Set());
  }

  async function saveWorkHours() {
    if (!editing) return;
    const hoursNum = Number(workHours);
    if (!Number.isInteger(hoursNum) || hoursNum < 4 || hoursNum > 16) {
      setFormError("Work hours must be a whole number from 4 to 16.");
      return;
    }
    setSaving(true);
    setFormError(null);
    const { error: rpcError } = await supabase.rpc(
      "set_assistant_day_work_hours",
      {
        p_user: editing.user_id,
        p_day: workHoursDay,
        p_hours: hoursNum,
      },
    );
    setSaving(false);
    if (rpcError) {
      setFormError(rpcError.message);
      return;
    }
    await load();
  }

  async function resetWorkHours() {
    if (!editing) return;
    setSaving(true);
    setFormError(null);
    const { error: rpcError } = await supabase.rpc(
      "clear_assistant_day_work_hours",
      {
        p_user: editing.user_id,
        p_day: workHoursDay,
      },
    );
    setSaving(false);
    if (rpcError) {
      setFormError(rpcError.message);
      return;
    }
    setWorkHours("8");
    await load();
  }

  const resetTarget = useMemo(
    () => people.find((p) => p.user_id === resetUserId) ?? null,
    [people, resetUserId],
  );

  const resetPeople = useMemo(() => {
    const list = people
      .filter((p) => p.role === "assistant")
      .sort((a, b) =>
        publicDisplayName({
          full_name: a.full_name,
          public_name: a.public_name,
        }).localeCompare(
          publicDisplayName({
            full_name: b.full_name,
            public_name: b.public_name,
          }),
        ),
      );
    return list;
  }, [people]);

  function requestResetDay() {
    setResetError(null);
    if (!resetUserId) {
      setResetError("Select an assistant first.");
      return;
    }
    setResetConfirmOpen(true);
  }

  async function confirmResetDay() {
    if (!resetUserId) return;
    setResetBusy(true);
    setResetError(null);
    const { error: rpcError } = await supabase.rpc("reset_assistant_office_day", {
      p_user: resetUserId,
      p_day: easternCalendarDay(),
    });
    setResetBusy(false);
    if (rpcError) {
      setResetError(rpcError.message);
      return;
    }
    setResetConfirmOpen(false);
    setResetUserId("");
    await load();
  }

  const openBreakPeople = useMemo(() => {
    return [...people]
      .filter((p) => p.role === "assistant")
      .sort((a, b) =>
        publicDisplayName({
          full_name: a.full_name,
          public_name: a.public_name,
        }).localeCompare(
          publicDisplayName({
            full_name: b.full_name,
            public_name: b.public_name,
          }),
        ),
      );
  }, [people]);

  async function openBreakToday() {
    setOpenBreakError(null);
    setOpenBreakOk(null);
    if (!openBreakUserId) {
      setOpenBreakError("Select an assistant first.");
      return;
    }
    setOpenBreakBusy(true);
    const { error: rpcError } = await supabase.rpc("open_assistant_break_today", {
      p_user: openBreakUserId,
    });
    setOpenBreakBusy(false);
    if (rpcError) {
      setOpenBreakError(rpcError.message);
      return;
    }
    const person = people.find((p) => p.user_id === openBreakUserId);
    const label = person
      ? publicDisplayName({
          full_name: person.full_name,
          public_name: person.public_name,
        })
      : "Assistant";
    setOpenBreakOk(
      `Break opened for ${label} today — they can tap Break now (peer / near-end / cooldown bypassed).`,
    );
    setOpenBreakUserId("");
    await load();
  }

  async function saveBulkWorkHours() {
    const hoursNum = Number(bulkHours);
    if (!Number.isInteger(hoursNum) || hoursNum < 4 || hoursNum > 16) {
      setBulkError("Work hours must be a whole number from 4 to 16.");
      return;
    }
    if (bulkSelected.size === 0) {
      setBulkError("Select at least one assistant.");
      return;
    }
    setBulkSaving(true);
    setBulkError(null);
    const ids = [...bulkSelected];
    const failures: string[] = [];
    for (const userId of ids) {
      const { error: rpcError } = await supabase.rpc(
        "set_assistant_day_work_hours",
        {
          p_user: userId,
          p_day: bulkDay,
          p_hours: hoursNum,
        },
      );
      if (rpcError) {
        const person = people.find((p) => p.user_id === userId);
        const label = person
          ? publicDisplayName({
              full_name: person.full_name,
              public_name: person.public_name,
            })
          : "Someone";
        failures.push(`${label}: ${rpcError.message}`);
      }
    }
    setBulkSaving(false);
    if (failures.length > 0) {
      setBulkError(
        failures.length === ids.length
          ? failures.join(" · ")
          : `Saved ${ids.length - failures.length} of ${ids.length}. ${failures.join(" · ")}`,
      );
      await load();
      return;
    }
    setBulkOpen(false);
    await load();
  }

  const chipStyle = (active: boolean) =>
    active
      ? {
          background: C.chipBg,
          borderColor: C.teal,
          color: C.text,
        }
      : {
          background: C.panel,
          borderColor: C.btnBorder,
          color: C.secondary,
        };

  return (
    <div
      className="h-full overflow-y-auto font-sans"
      style={{
        background: C.page,
        color: C.text,
        fontFamily: "Inter, var(--font-sans), ui-sans-serif, system-ui, sans-serif",
        paddingBottom: "max(1rem, env(safe-area-inset-bottom))",
      }}
    >
      <div className="mx-auto flex max-w-[1400px] flex-col gap-3 px-4 py-4 md:gap-4 md:px-6 md:py-5">
        {/* 1. Header */}
        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0">
            <h1 className="text-[20px] font-bold leading-tight" style={{ color: C.text }}>
              Clock
            </h1>
            <p className="mt-1 text-[13px]" style={{ color: C.muted }}>
              Assistants and managers: work status and time spent working.
            </p>
          </div>
          <div className="flex w-full flex-col gap-2 md:items-end">
            <div
              className="flex w-full gap-1 rounded-[10px] border p-1 md:inline-flex md:w-auto md:flex-wrap"
              style={{ borderColor: C.border, background: C.panel }}
              role="group"
              aria-label="Clock actions"
            >
              <button
                type="button"
                onClick={openBulkHours}
                className={`h-11 min-w-0 flex-1 rounded-lg px-2 text-[12px] font-semibold md:h-9 md:flex-none md:px-3 ${focusRing()}`}
                style={{ color: C.secondary }}
              >
                Set hours
              </button>
              <a
                href={`/api/clock/hours-export?${hoursExportQuery}`}
                className={`inline-flex h-11 min-w-0 flex-1 items-center justify-center rounded-lg px-2 text-[12px] font-semibold md:h-9 md:flex-none md:px-3 ${focusRing()}`}
                style={{ background: C.teal, color: C.tealInk }}
              >
                Hours Excel
              </a>
            </div>
            <div
              className="flex w-full flex-col gap-1.5 sm:flex-row sm:items-center md:w-auto"
              style={{ maxWidth: "100%" }}
            >
              <label className="sr-only" htmlFor="clock-reset-assistant">
                Select assistant to reset today
              </label>
              <select
                id="clock-reset-assistant"
                value={resetUserId}
                onChange={(e) => {
                  setResetUserId(e.target.value);
                  setResetError(null);
                }}
                className={`h-11 min-w-0 flex-1 rounded-[9px] border px-3 text-[12px] font-semibold md:h-9 md:min-w-[14rem] ${focusRing()}`}
                style={{
                  borderColor: C.border,
                  background: C.panel,
                  color: C.text,
                }}
              >
                <option value="">Reset today — pick assistant</option>
                {resetPeople.map((p) => (
                  <option key={p.user_id} value={p.user_id}>
                    {publicDisplayName({
                      full_name: p.full_name,
                      public_name: p.public_name,
                    })}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!resetUserId || resetBusy}
                onClick={requestResetDay}
                className={`h-11 shrink-0 rounded-[9px] border px-3 text-[12px] font-semibold md:h-9 ${focusRing()}`}
                style={{
                  borderColor: C.btnBorder,
                  color: C.secondary,
                  background: C.panel,
                  opacity: !resetUserId || resetBusy ? 0.5 : 1,
                }}
              >
                Reset today
              </button>
            </div>
            {resetError && !resetConfirmOpen && (
              <p className="text-[12px]" style={{ color: "#f87171" }}>
                {resetError}
              </p>
            )}
            <div
              className="flex w-full flex-col gap-1.5 sm:flex-row sm:items-center md:w-auto"
              style={{ maxWidth: "100%" }}
            >
              <label className="sr-only" htmlFor="clock-open-break-assistant">
                Select assistant to open break today
              </label>
              <select
                id="clock-open-break-assistant"
                value={openBreakUserId}
                onChange={(e) => {
                  setOpenBreakUserId(e.target.value);
                  setOpenBreakError(null);
                  setOpenBreakOk(null);
                }}
                className={`h-11 min-w-0 flex-1 rounded-[9px] border px-3 text-[12px] font-semibold md:h-9 md:min-w-[14rem] ${focusRing()}`}
                style={{
                  borderColor: C.border,
                  background: C.panel,
                  color: C.text,
                }}
              >
                <option value="">Open break — pick assistant</option>
                {openBreakPeople.map((p) => (
                  <option key={p.user_id} value={p.user_id}>
                    {publicDisplayName({
                      full_name: p.full_name,
                      public_name: p.public_name,
                    })}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={!openBreakUserId || openBreakBusy}
                onClick={() => void openBreakToday()}
                className={`h-11 shrink-0 rounded-[9px] border px-3 text-[12px] font-semibold md:h-9 ${focusRing()}`}
                style={{
                  borderColor: C.teal,
                  color: C.tealInk,
                  background: C.teal,
                  opacity: !openBreakUserId || openBreakBusy ? 0.5 : 1,
                }}
              >
                {openBreakBusy ? "Opening…" : "Open break"}
              </button>
            </div>
            {openBreakError && (
              <p className="text-[12px]" style={{ color: "#f87171" }}>
                {openBreakError}
              </p>
            )}
            {openBreakOk && (
              <p className="text-[12px]" style={{ color: C.working }}>
                {openBreakOk}
              </p>
            )}
          </div>
        </div>

        {/* 2. Summary strip */}
        <div className="grid grid-cols-2 gap-2 md:gap-3 lg:grid-cols-4">
          <SummaryCard
            label="Working now"
            value={String(statusCounts.working)}
            valueColor={C.working}
          />
          <SummaryCard label="Off work" value={String(statusCounts.off)} />
          <SummaryCard label="On break" value={String(statusCounts.onBreak)} />
          <SummaryCard
            label="Total worked today"
            value={formatMinutes(totalWorkedMinutes)}
          />
        </div>

        {/* 3. Filters — mobile: one scroll row; desktop: wrap layout */}
        <div className="md:hidden">
          <div
            className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            role="group"
            aria-label="Period and status filters"
          >
            {PERIODS.map((p) => {
              const active = period === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setPeriod(p.id)}
                  className={`h-10 shrink-0 rounded-lg px-3 text-[12px] font-semibold ${focusRing()}`}
                  style={
                    active
                      ? { background: C.teal, color: C.tealInk }
                      : {
                          background: C.panel,
                          color: C.secondary,
                          border: `1px solid ${C.border}`,
                        }
                  }
                >
                  {p.label}
                </button>
              );
            })}
            {period === "custom" && (
              <>
                <Input
                  type="date"
                  value={dayFrom}
                  aria-label="Start date"
                  onChange={(e) => setDayFrom(e.target.value)}
                  className="h-10 w-[10.5rem] shrink-0 border-[#3a4256] bg-[#1b1f29] text-[#e8ecf2]"
                />
                <Input
                  type="date"
                  value={dayTo}
                  aria-label="End date"
                  onChange={(e) => setDayTo(e.target.value)}
                  className="h-10 w-[10.5rem] shrink-0 border-[#3a4256] bg-[#1b1f29] text-[#e8ecf2]"
                />
              </>
            )}
            {(
              [
                { id: "all" as const, label: "All", count: statusCounts.all },
                {
                  id: "working" as const,
                  label: "Working",
                  count: statusCounts.working,
                },
                {
                  id: "off_work" as const,
                  label: "Off work",
                  count: statusCounts.off,
                },
              ] as const
            ).map((chip) => {
              const active = statusFilter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(chip.id)}
                  className={`h-10 shrink-0 rounded-full border px-3 text-[12px] font-semibold ${focusRing()}`}
                  style={chipStyle(active)}
                >
                  {chip.label} · {chip.count}
                </button>
              );
            })}
          </div>
        </div>

        <div className="hidden flex-col gap-3 md:flex lg:flex-row lg:items-center lg:justify-between">
          <PeriodFilters
            period={period}
            dayFrom={dayFrom}
            dayTo={dayTo}
            onPeriod={setPeriod}
            onDayFrom={setDayFrom}
            onDayTo={setDayTo}
          />
          <div
            className="inline-flex flex-wrap gap-2"
            role="group"
            aria-label="Status filter"
          >
            {(
              [
                { id: "all" as const, label: "All", count: statusCounts.all },
                {
                  id: "working" as const,
                  label: "Working",
                  count: statusCounts.working,
                },
                {
                  id: "off_work" as const,
                  label: "Off work",
                  count: statusCounts.off,
                },
              ] as const
            ).map((chip) => {
              const active = statusFilter === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setStatusFilter(chip.id)}
                  className={`h-9 rounded-full border px-3 text-[12px] font-semibold ${focusRing()}`}
                  style={chipStyle(active)}
                >
                  {chip.label} · {chip.count}
                </button>
              );
            })}
          </div>
        </div>

        {error && (
          <p className="text-sm text-red-400">{error}</p>
        )}
        {loading && (
          <p className="text-[13px]" style={{ color: C.muted }}>
            Loading…
          </p>
        )}

        {/* 4a. Mobile person cards (<768px) */}
        <div className="space-y-3 md:hidden">
          {!loading && visiblePeople.length === 0 && (
            <p className="py-8 text-center text-[13px]" style={{ color: C.muted }}>
              {statusFilter === "working"
                ? "No one is Working right now."
                : statusFilter === "off_work"
                  ? "No one is Off work right now."
                  : "No assistants or managers."}
            </p>
          )}
          {visiblePeople.map((p) => {
            const hour = hours.get(p.user_id);
            const rules = breakRules.get(p.user_id) ?? null;
            const open = expandedId === p.user_id;
            const m = buildPersonMetrics(
              p,
              hour,
              rules,
              workedLabel(p.user_id),
            );
            return (
              <div
                key={p.user_id}
                className="rounded-[12px] border p-3.5"
                style={{ background: C.panel, borderColor: C.border }}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p
                      className="truncate text-[15px] font-semibold"
                      style={{ color: C.text }}
                    >
                      {m.name}
                    </p>
                    <p
                      className="mt-0.5 truncate text-[12px] capitalize"
                      style={{ color: C.muted }}
                    >
                      {roleLabel(p.role)}
                    </p>
                  </div>
                  <StatusPill status={p.work_status} />
                </div>

                <div className="mt-3 grid grid-cols-3 gap-2">
                  {(
                    [
                      { label: "Period", value: m.todayLabel },
                      { label: "Day goal", value: m.dayGoalText },
                      { label: "In now", value: m.inNowLabel },
                    ] as const
                  ).map((stat) => (
                    <div key={stat.label} className="min-w-0">
                      <p
                        className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                        style={{ color: C.muted }}
                      >
                        {stat.label}
                      </p>
                      <p
                        className="mt-0.5 truncate text-[16px] font-bold tabular-nums"
                        style={{ color: C.text }}
                        title={stat.value}
                      >
                        {stat.value}
                      </p>
                    </div>
                  ))}
                </div>

                <div className="mt-2">
                  <ProgressBar pct={m.dayGoalPct} color={C.teal} />
                </div>

                <div className="mt-3">
                  <div className="flex items-baseline justify-between gap-2">
                    <p
                      className="min-w-0 truncate text-[12px]"
                      style={{ color: C.secondary }}
                      title={m.breakSummary}
                    >
                      {m.breakSummary}
                    </p>
                    <p
                      className="shrink-0 text-[11px] tabular-nums"
                      style={{ color: C.muted }}
                    >
                      {m.breakUsedLabel}
                    </p>
                  </div>
                  <ProgressBar pct={m.breakPct} color={C.amber} />
                </div>

                <div className="mt-3 flex gap-2">
                  {hour ? (
                    <button
                      type="button"
                      onClick={() => openHours(hour)}
                      className={`h-11 min-w-0 flex-1 rounded-lg border px-3 text-[12px] font-semibold ${focusRing()}`}
                      style={{
                        borderColor: C.btnBorder,
                        color: C.teal,
                        background: "transparent",
                      }}
                    >
                      Work hours
                    </button>
                  ) : (
                    <div
                      className="flex h-11 min-w-0 flex-1 items-center justify-center rounded-lg border text-[12px]"
                      style={{ borderColor: C.btnBorder, color: C.muted }}
                    >
                      —
                    </div>
                  )}
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => toggleExpanded(p.user_id)}
                    className={`inline-flex h-11 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-[12px] font-semibold ${focusRing()}`}
                    style={{
                      borderColor: C.btnBorder,
                      color: C.secondary,
                      background: open ? C.header : "transparent",
                    }}
                  >
                    Details
                    <Chevron open={open} />
                  </button>
                </div>

                {open && (
                  <div
                    className="mt-3 grid grid-cols-2 gap-3 border-t pt-3"
                    style={{ borderColor: C.border }}
                  >
                    <DetailCell
                      label="Main break"
                      value={m.main.value}
                      note={m.main.note}
                    />
                    <DetailCell
                      label="Break remaining"
                      value={m.remain}
                      note={m.remainNote}
                    />
                    <DetailCell label="Cooldown" value={m.cool} />
                    <div className="col-span-2 min-w-0">
                      <p
                        className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                        style={{ color: C.muted }}
                      >
                        Period groups
                      </p>
                      <p
                        className="mt-1 text-[14px] font-semibold"
                        style={{ color: C.text }}
                      >
                        {m.periodRooms.length === 0
                          ? "—"
                          : m.periodRooms.join(", ")}
                      </p>
                      {m.periodRooms.length > 2 && (
                        <button
                          type="button"
                          onClick={() => setMoreFor(p)}
                          className={`mt-1 h-11 text-[12px] font-semibold ${focusRing()}`}
                          style={{ color: C.teal }}
                        >
                          Show all groups
                        </button>
                      )}
                      {m.activeRooms.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setMoreFor(p)}
                          className={`mt-1 h-11 text-[12px] font-semibold ${focusRing()}`}
                          style={{ color: C.teal }}
                        >
                          +{m.activeRooms.length - 1} more in now
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* 4b. Desktop table panel (≥768px) */}
        <div
          className="hidden overflow-hidden rounded-[12px] border md:block"
          style={{ background: C.panel, borderColor: C.border }}
        >
          <div className="overflow-x-auto">
            <div className="min-w-[1040px]">
              <div
                className="grid items-center gap-4 px-5 py-3"
                style={{
                  gridTemplateColumns: ROW_GRID,
                  background: C.header,
                  borderBottom: `1px solid ${C.border}`,
                }}
              >
                {(
                  [
                    "Name",
                    "Status",
                    "Period",
                    "Day goal",
                    "Break",
                    "In now",
                    "",
                  ] as const
                ).map((label, i) => (
                  <div
                    key={`${label}-${i}`}
                    className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                    style={{ color: C.muted }}
                  >
                    {label}
                  </div>
                ))}
              </div>

              {!loading && visiblePeople.length === 0 && (
                <p
                  className="px-5 py-10 text-center text-[13px]"
                  style={{ color: C.muted }}
                >
                  {statusFilter === "working"
                    ? "No one is Working right now."
                    : statusFilter === "off_work"
                      ? "No one is Off work right now."
                      : "No assistants or managers."}
                </p>
              )}

              {visiblePeople.map((p) => {
                const hour = hours.get(p.user_id);
                const rules = breakRules.get(p.user_id) ?? null;
                const open = expandedId === p.user_id;
                const m = buildPersonMetrics(
                  p,
                  hour,
                  rules,
                  workedLabel(p.user_id),
                );

                return (
                  <div
                    key={p.user_id}
                    style={{ borderBottom: `1px solid ${C.rowBorder}` }}
                  >
                    <div
                      className="grid items-center gap-4 px-5 py-2"
                      style={{
                        gridTemplateColumns: ROW_GRID,
                        minHeight: 56,
                      }}
                    >
                      <button
                        type="button"
                        aria-expanded={open}
                        onClick={() => toggleExpanded(p.user_id)}
                        className={`flex min-h-9 min-w-0 items-center gap-2 rounded-lg text-left ${focusRing("-outline-offset-2")}`}
                      >
                        <Chevron open={open} />
                        <span className="min-w-0">
                          <span
                            className="block truncate text-[14px] font-semibold"
                            style={{ color: C.text }}
                          >
                            {m.name}
                          </span>
                          <span
                            className="mt-0.5 block truncate text-[12px] capitalize"
                            style={{ color: C.muted }}
                          >
                            {roleLabel(p.role)}
                          </span>
                        </span>
                      </button>

                      <div>
                        <StatusPill status={p.work_status} />
                      </div>

                      <div
                        className="text-[15px] font-bold tabular-nums"
                        style={{ color: C.text }}
                      >
                        {m.todayLabel}
                      </div>

                      <div className="min-w-0">
                        <p
                          className="truncate text-[12px] tabular-nums"
                          style={{ color: C.secondary }}
                          title={m.dayGoalText}
                        >
                          {m.dayGoalText}
                        </p>
                        <ProgressBar pct={m.dayGoalPct} color={C.teal} />
                      </div>

                      <div className="min-w-0">
                        <p
                          className="truncate text-[12px]"
                          style={{ color: C.secondary }}
                          title={m.breakSummary}
                        >
                          {m.breakSummary}
                        </p>
                        <ProgressBar pct={m.breakPct} color={C.amber} />
                        <p
                          className="mt-0.5 truncate text-[10px] tabular-nums"
                          style={{ color: C.muted }}
                        >
                          {m.breakBudgetLabel}
                        </p>
                      </div>

                      <div className="min-w-0 text-[13px]" style={{ color: C.text }}>
                        {m.activeRooms.length === 0 ? (
                          <span style={{ color: C.muted }}>—</span>
                        ) : m.activeRooms.length <= 1 ? (
                          <span className="truncate" title={m.activeRooms[0]}>
                            {m.activeRooms[0]}
                          </span>
                        ) : (
                          <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1">
                            <span className="truncate">{m.activeRooms[0]}</span>
                            <button
                              type="button"
                              onClick={() => setMoreFor(p)}
                              className={`h-9 text-[12px] font-semibold ${focusRing()}`}
                              style={{ color: C.teal }}
                            >
                              +{m.activeRooms.length - 1} more
                            </button>
                          </span>
                        )}
                      </div>

                      <div className="flex justify-end">
                        {hour ? (
                          <button
                            type="button"
                            onClick={() => openHours(hour)}
                            className={`h-9 rounded-lg border px-3 text-[12px] font-semibold ${focusRing()}`}
                            style={{
                              borderColor: C.btnBorder,
                              color: C.teal,
                              background: "transparent",
                            }}
                          >
                            Work hours
                          </button>
                        ) : (
                          <span style={{ color: C.muted }}>—</span>
                        )}
                      </div>
                    </div>

                    {open && (
                      <div
                        className="grid gap-4 px-5 pb-4 pl-[46px] pt-3 sm:grid-cols-2 lg:grid-cols-3"
                        style={{ background: C.header }}
                      >
                        <DetailCell
                          label="Main break"
                          value={m.main.value}
                          note={m.main.note}
                        />
                        <DetailCell
                          label="Break remaining"
                          value={m.remain}
                          note={m.remainNote}
                        />
                        <DetailCell label="Cooldown" value={m.cool} />
                        <div className="min-w-0 sm:col-span-2 lg:col-span-3">
                          <p
                            className="text-[11px] font-semibold uppercase tracking-[0.06em]"
                            style={{ color: C.muted }}
                          >
                            Period groups
                          </p>
                          <p
                            className="mt-1 text-[14px] font-semibold"
                            style={{ color: C.text }}
                          >
                            {m.periodRooms.length === 0
                              ? "—"
                              : m.periodRooms.join(", ")}
                          </p>
                          {m.periodRooms.length > 2 && (
                            <button
                              type="button"
                              onClick={() => setMoreFor(p)}
                              className={`mt-1 h-9 text-[12px] font-semibold ${focusRing()}`}
                              style={{ color: C.teal }}
                            >
                              Show all groups
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <Modal
        title={
          editing
            ? `${publicDisplayName({
                full_name: editing.full_name,
                public_name: editing.public_name,
              })} — work hours`
            : "Work hours"
        }
        open={Boolean(editing)}
        onClose={() => setEditing(null)}
      >
        <div className="space-y-5">
          {formError && (
            <p className="text-sm text-desk-danger-text">{formError}</p>
          )}

          <section className="space-y-3 rounded-[12px] border border-desk-border bg-desk-alt p-3.5">
            <div>
              <p className="text-[13px] font-semibold text-desk-text">
                Work hours for the day
              </p>
              <p className="mt-0.5 text-[12px] text-desk-muted">
                Eastern time calendar day. Whole hours from 4 to 16 (default 8).
              </p>
            </div>
            <div className="grid gap-2 sm:grid-cols-[1fr_6rem] sm:items-center">
              <Input
                type="date"
                aria-label="Work hours day"
                value={workHoursDay}
                onChange={(e) => setWorkHoursDay(e.target.value)}
                className="h-9 w-full"
              />
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={4}
                  max={16}
                  step={1}
                  aria-label="Work hours"
                  value={workHours}
                  onChange={(e) => setWorkHours(e.target.value)}
                  className="h-9 w-full"
                />
                <span className="shrink-0 text-[13px] text-desk-muted">h</span>
              </div>
            </div>
            <p className="text-[12px] text-desk-muted">
              Break for that day:{" "}
              <span className="font-semibold text-desk-text">
                {previewBreakMinutes == null
                  ? "—"
                  : `${previewBreakMinutes} min`}
              </span>{" "}
              (automatic, not editable)
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => void saveWorkHours()}
                className="h-9 rounded-[9px] bg-desk-accent px-3 text-[12px] font-semibold text-desk-on-accent hover:brightness-110 disabled:opacity-50"
              >
                Save work hours
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void resetWorkHours()}
                className="h-9 rounded-[9px] border border-desk-border bg-desk-panel px-3 text-[12px] font-semibold text-desk-text hover:bg-desk-hover disabled:opacity-50"
              >
                Reset to 8h
              </button>
            </div>
          </section>
        </div>
      </Modal>

      <Modal
        title="Set work hours"
        subtitle="Pick people, then apply the same day hours to all of them."
        open={bulkOpen}
        onClose={() => {
          if (!bulkSaving) setBulkOpen(false);
        }}
        size="md"
        footer={
          <>
            <button
              type="button"
              disabled={bulkSaving}
              onClick={() => setBulkOpen(false)}
              className="h-11 rounded-[9px] border border-desk-strong px-4 text-[14px] font-medium text-desk-text hover:bg-desk-hover disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={bulkSaving || bulkSelected.size === 0}
              onClick={() => void saveBulkWorkHours()}
              className="h-11 rounded-[9px] bg-desk-accent px-4 text-[14px] font-semibold text-desk-on-accent hover:brightness-110 disabled:opacity-50"
            >
              {bulkSaving
                ? "Saving…"
                : `Apply to ${bulkSelected.size || "…"}`}
            </button>
          </>
        }
      >
        <div className="space-y-4">
          {bulkError && (
            <p className="text-sm text-desk-danger-text">{bulkError}</p>
          )}

          <div className="grid gap-2 sm:grid-cols-[1fr_6rem] sm:items-center">
            <Input
              type="date"
              aria-label="Work hours day"
              value={bulkDay}
              onChange={(e) => setBulkDay(e.target.value)}
              className="h-10 w-full"
            />
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={4}
                max={16}
                step={1}
                aria-label="Work hours for selected people"
                value={bulkHours}
                onChange={(e) => setBulkHours(e.target.value)}
                className="h-10 w-full"
              />
              <span className="shrink-0 text-[13px] text-desk-muted">h</span>
            </div>
          </div>
          <p className="text-[12px] text-desk-muted">
            Break for that day:{" "}
            <span className="font-semibold text-desk-text">
              {bulkPreviewBreakMinutes == null
                ? "—"
                : `${bulkPreviewBreakMinutes} min`}
            </span>{" "}
            (automatic)
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="search"
              value={bulkFilter}
              onChange={(e) => setBulkFilter(e.target.value)}
              placeholder="Filter by name"
              aria-label="Filter assistants"
              className="h-9 min-w-0 flex-1"
            />
            <button
              type="button"
              onClick={selectAllBulkVisible}
              className="h-9 rounded-[9px] border border-desk-border px-3 text-[12px] font-semibold text-desk-text hover:bg-desk-hover"
            >
              Select shown
            </button>
            <button
              type="button"
              onClick={clearBulkSelection}
              className="h-9 rounded-[9px] border border-desk-border px-3 text-[12px] font-semibold text-desk-muted hover:bg-desk-hover"
            >
              Clear
            </button>
          </div>

          <ul className="max-h-[min(42dvh,22rem)] divide-y divide-desk-border overflow-y-auto rounded-[12px] border border-desk-border">
            {bulkPeople.map((p) => {
              const name = publicDisplayName({
                full_name: p.full_name,
                public_name: p.public_name,
              });
              const checked = bulkSelected.has(p.user_id);
              return (
                <li key={p.user_id}>
                  <label className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-desk-hover">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleBulkPerson(p.user_id)}
                      className="size-4 accent-[#2bb5c4]"
                    />
                    <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-desk-text">
                      {name}
                    </span>
                    <span className="shrink-0 text-[11px] capitalize text-desk-muted">
                      {p.role.replaceAll("_", " ")}
                    </span>
                  </label>
                </li>
              );
            })}
            {bulkPeople.length === 0 && (
              <li className="px-3 py-6 text-center text-[13px] text-desk-muted">
                No matching people.
              </li>
            )}
          </ul>
        </div>
      </Modal>

      <Modal
        title="Reset today’s hours?"
        open={resetConfirmOpen}
        onClose={() => {
          if (!resetBusy) setResetConfirmOpen(false);
        }}
        size="sm"
        footer={
          <>
            <button
              type="button"
              disabled={resetBusy}
              onClick={() => setResetConfirmOpen(false)}
              className="h-11 rounded-[9px] border border-desk-strong px-4 text-[14px] font-medium text-desk-text hover:bg-desk-hover disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={resetBusy}
              onClick={() => void confirmResetDay()}
              className="h-11 rounded-[9px] bg-desk-danger px-4 text-[14px] font-semibold text-white hover:brightness-110 disabled:opacity-50"
            >
              {resetBusy ? "Resetting…" : "Reset today"}
            </button>
          </>
        }
      >
        <div className="space-y-3">
          {resetError && (
            <p className="text-sm text-desk-danger-text">{resetError}</p>
          )}
          <p className="text-[14px] leading-snug text-desk-text">
            Clear{" "}
            <span className="font-semibold">
              {resetTarget
                ? publicDisplayName({
                    full_name: resetTarget.full_name,
                    public_name: resetTarget.public_name,
                  })
                : "this assistant"}
            </span>
            ’s worked hours for today only. Other days stay unchanged. If they
            are clocked in, they stay Working and today’s hours start again
            from zero.
          </p>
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
        <div className="space-y-4">
          <div>
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
              In now
            </p>
            <ul className="space-y-1">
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
          </div>
          <div className="border-t border-line pt-3">
            <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">
              Period
            </p>
            <ul className="space-y-1">
              {(moreFor?.clocked_rooms ?? []).length === 0 ? (
                <li className="text-[13px] text-muted">None</li>
              ) : (
                (moreFor?.clocked_rooms ?? []).map((name) => (
                  <li key={name} className="text-[14px] text-ink">
                    {name}
                  </li>
                ))
              )}
            </ul>
          </div>
        </div>
      </Modal>
    </div>
  );
}
