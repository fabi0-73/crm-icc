"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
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
  clocked_rooms: string[] | null;
  last_clock_at: string | null;
};

const STALE_MS = 24 * 60 * 60 * 1000;

function isStale(p: Person, now = Date.now()): boolean {
  if (!p.last_clock_at) return true;
  const t = Date.parse(p.last_clock_at);
  if (Number.isNaN(t)) return true;
  return now - t >= STALE_MS;
}

function formatLastClock(iso: string | null): string {
  if (!iso) return "Never clocked in or out";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "Never clocked in or out";
  const mins = Math.max(0, Math.floor((Date.now() - t) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

type StatusTotals = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  role: string;
  working_minutes: number;
  break_minutes: number;
  off_work_minutes: number;
};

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
  const [day, setDay] = useState(() => new Date().toISOString().slice(0, 10));
  const [people, setPeople] = useState<Person[]>([]);
  const [totals, setTotals] = useState<StatusTotals[]>([]);
  const [totalsOpen, setTotalsOpen] = useState(false);
  const [totalsPeriod, setTotalsPeriod] = useState<Period>("today");
  const [totalsDay, setTotalsDay] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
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

  const stalePeople = useMemo(
    () =>
      people.filter(
        (p) => p.role === "assistant" && isStale(p)
      ),
    [people]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const { data, error: rpcError } = await supabase.rpc("list_staff_clock", {
      p_period: period,
      p_day: period === "custom" ? day : null,
    });
    if (rpcError) setError(rpcError.message);
    setPeople((data ?? []) as Person[]);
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
      `Clear all Working / Break / Off Work time for ${label}${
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
    const id = window.setInterval(() => {
      void load();
      if (totalsOpen) void loadTotals();
    }, 30_000);
    return () => window.clearInterval(id);
  }, [load, loadTotals, totalsOpen]);

  return (
    <div className="h-full overflow-y-auto pb-[max(1rem,env(safe-area-inset-bottom))]">
      <PageHeader
        title="Clock"
        subtitle="Assistants and managers: current clock and work status."
      />

      <div className="flex flex-col gap-3 border-b border-line px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
        <PeriodFilters
          period={period}
          day={day}
          onPeriod={setPeriod}
          onDay={setDay}
        />
        <button
          type="button"
          onClick={() => setTotalsOpen(true)}
          className="h-10 w-full shrink-0 rounded-xl bg-brand-600 px-4 text-[13px] font-semibold text-white hover:bg-brand-700 sm:h-8 sm:w-auto sm:rounded-lg sm:px-3 sm:text-[12px]"
        >
          Time worked
        </button>
      </div>

      {error && <p className="px-4 pt-3 text-sm text-red-700">{error}</p>}
      {loading && <p className="px-4 pt-3 text-[13px] text-muted">Loading…</p>}

      {!loading && stalePeople.length > 0 && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-3 dark:border-amber-900/40 dark:bg-amber-950/30">
          <p className="text-[13px] font-semibold text-amber-900 dark:text-amber-200">
            No clock in/out for over 1 day
          </p>
          <p className="mt-0.5 text-[12px] text-amber-800/80 dark:text-amber-200/70">
            These assistants have not clocked in or clocked out in more than 24
            hours.
          </p>
          <ul className="mt-2 space-y-1.5">
            {stalePeople.map((p) => (
              <li
                key={p.user_id}
                className="flex items-center justify-between gap-2 rounded-xl border border-amber-200/80 bg-paper px-3 py-2 dark:border-amber-900/50"
              >
                <div className="min-w-0">
                  <p className="truncate text-[14px] font-medium text-ink">
                    {publicDisplayName({
                      full_name: p.full_name,
                      public_name: p.public_name,
                    })}
                  </p>
                  <p className="text-[12px] text-muted">
                    {!p.last_clock_at
                      ? "Not clocked yet"
                      : p.clocked_in
                        ? "Still clocked in"
                        : "Clocked out"}{" "}
                    · {formatLastClock(p.last_clock_at)}
                  </p>
                </div>
                <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">
                  Stale
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Mobile roster cards */}
      <div className="space-y-2 px-4 py-3 sm:hidden">
        {people.map((p) => {
          const rooms = p.clocked_rooms ?? [];
          const stale = p.role === "assistant" && isStale(p);
          return (
            <div
              key={p.user_id}
              className={`rounded-2xl border bg-paper p-3 ${
                stale
                  ? "border-amber-300 dark:border-amber-800"
                  : "border-line"
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-[15px] font-semibold text-ink">
                    {publicDisplayName({
                      full_name: p.full_name,
                      public_name: p.public_name,
                    })}
                  </p>
                  <p className="capitalize text-[12px] text-muted">
                    {roleLabel(p.role)}
                    {stale ? ` · ${formatLastClock(p.last_clock_at)}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  {stale && (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">
                      Stale
                    </span>
                  )}
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                      !p.last_clock_at
                        ? "bg-mist text-muted"
                        : p.clocked_in
                          ? "bg-emerald-50 text-emerald-700"
                          : "bg-mist text-muted"
                    }`}
                  >
                    {!p.last_clock_at
                      ? "Not clocked yet"
                      : p.clocked_in
                        ? "Clocked in"
                        : "Clocked out"}
                  </span>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
                <span className="text-ink">{workLabel(p.work_status)}</span>
                <span className="min-w-0 text-muted">
                  <RoomsCell
                    rooms={rooms}
                    onShowMore={() => setMoreFor(p)}
                  />
                </span>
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
            <Th>Clock</Th>
            <Th>Last clock</Th>
            <Th>Work</Th>
            <Th>Groups</Th>
          </THead>
          <TBody>
            {people.map((p) => {
              const rooms = p.clocked_rooms ?? [];
              const stale = p.role === "assistant" && isStale(p);
              return (
                <tr
                  key={p.user_id}
                  className={stale ? "bg-amber-50/70 dark:bg-amber-950/20" : undefined}
                >
                  <Td>
                    <span className="inline-flex flex-wrap items-center gap-2">
                      {publicDisplayName({
                        full_name: p.full_name,
                        public_name: p.public_name,
                      })}
                      {stale && (
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">
                          Stale
                        </span>
                      )}
                    </span>
                  </Td>
                  <Td className="capitalize text-muted">
                    {roleLabel(p.role)}
                  </Td>
                  <Td>
                    {!p.last_clock_at
                      ? "Not clocked yet"
                      : p.clocked_in
                        ? "Clocked in"
                        : "Clocked out"}
                  </Td>
                  <Td className={stale ? "font-medium text-amber-800 dark:text-amber-200" : "text-muted"}>
                    {formatLastClock(p.last_clock_at)}
                  </Td>
                  <Td>{workLabel(p.work_status)}</Td>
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
              className="inline-flex h-9 w-full items-center justify-center rounded-full border border-red-200 bg-red-50 px-3 text-[12px] font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50 sm:h-8 sm:w-auto"
            >
              {clearing ? "Clearing…" : "Clear period"}
            </button>
          </div>
          {totalsError && (
            <p className="text-sm text-red-700">{totalsError}</p>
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
                <div className="mt-2 grid grid-cols-3 gap-2">
                  <TimeStat
                    label="Ne Pune"
                    value={formatMinutes(r.working_minutes)}
                  />
                  <TimeStat
                    label="Ne pushim"
                    value={formatMinutes(r.break_minutes)}
                  />
                  <TimeStat
                    label="Jashte Pune"
                    value={formatMinutes(r.off_work_minutes)}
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
                <Th>Jashte Pune</Th>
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
                    <Td className="tabular-nums">
                      {formatMinutes(r.off_work_minutes)}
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
        <p className="mb-2 text-[13px] text-muted">
          Agent groups they clocked into in this period:
        </p>
        <ul className="space-y-1">
          {(moreFor?.clocked_rooms ?? []).map((name) => (
            <li
              key={name}
              className="rounded-lg border border-line px-3 py-2 text-[14px] text-ink"
            >
              {name}
            </li>
          ))}
        </ul>
      </Modal>
    </div>
  );
}
