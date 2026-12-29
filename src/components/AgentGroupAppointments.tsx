"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Search, X } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  AppointmentStatusSelect,
  APPOINTMENT_STATUSES,
} from "@/components/AppointmentStatusSelect";
import { Input } from "@/components/ui/Field";

export type AppointmentRow = {
  id: string;
  booked_on: string;
  created_at: string;
  policy_number: string | null;
  client_name: string;
  phone: string;
  appt_date: string;
  appt_time: string;
  appt_tz: string | null;
  status: string | null;
  status_comment: string | null;
  dialer: string;
};

export type AppointmentComment = {
  id: string;
  appointment_id: string;
  author_name: string;
  body: string;
  created_at: string;
};

type Period = "today" | "week" | "month" | "all" | "custom";

/** Empty = all; "__none__" = unset status. */
type StatusFilter = "" | "__none__" | (typeof APPOINTMENT_STATUSES)[number];

type SortCol =
  | "booked"
  | "policy"
  | "client"
  | "phone"
  | "date"
  | "hour"
  | "status"
  | "dialer";

/** Date/time columns: newest first. Text columns: A–Z first. */
type SortDir = "asc" | "desc";

const PERIOD_LABELS: Record<Period, string> = {
  today: "Today",
  week: "Week",
  month: "Month",
  all: "All time",
  custom: "Custom",
};

const DATE_COLS = new Set<SortCol>(["booked", "date", "hour"]);

/** Current US Eastern calendar day (YYYY-MM-DD), matching appointment shift_day. */
function easternToday(d = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function day(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  if (!y || !m || !d) return date;
  return new Date(y, m - 1, d).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function hour(time: string, tz: string | null): string {
  const [hh, mm] = time.split(":").map(Number);
  const h12 = hh % 12 === 0 ? 12 : hh % 12;
  return `${h12}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}${tz ? ` ${tz}` : ""}`;
}

function textKey(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function digitsOnly(value: string | null | undefined): string {
  return (value ?? "").replace(/\D/g, "");
}

/** Match Policy #, client name, or phone only. */
function matchesAppointmentSearch(row: AppointmentRow, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  if (textKey(row.policy_number).includes(q)) return true;
  if (textKey(row.client_name).includes(q)) return true;
  if (textKey(row.phone).includes(q)) return true;
  const qDigits = digitsOnly(q);
  if (qDigits && digitsOnly(row.phone).includes(qDigits)) return true;
  return false;
}

function cmpText(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
}

function sortValue(row: AppointmentRow, col: SortCol): string {
  switch (col) {
    case "booked":
      return row.booked_on || row.created_at || "";
    case "policy":
      return textKey(row.policy_number);
    case "client":
      return textKey(row.client_name);
    case "phone":
      return textKey(row.phone);
    case "date":
      return row.appt_date || "";
    case "hour":
      return `${row.appt_date}T${row.appt_time || ""}`;
    case "status":
      return textKey(row.status);
    case "dialer":
      return textKey(row.dialer);
  }
}

type RpcRow = {
  id: string;
  booked_on: string;
  created_at: string;
  policy_number: string | null;
  client_name: string | null;
  phone: string;
  appt_date: string;
  appt_time: string;
  appt_tz: string | null;
  status: string | null;
  status_comment: string | null;
  booked_by: string | null;
};

function SortHeader({
  col,
  label,
  pad,
  active,
  dir,
  onSort,
}: {
  col: SortCol;
  label: string;
  pad: string;
  active: boolean;
  dir: SortDir;
  onSort: (col: SortCol) => void;
}) {
  const dateCol = DATE_COLS.has(col);
  const textBadge = active
    ? dir === "asc"
      ? "A–Z"
      : "Z–A"
    : "A–Z";
  const dateBadge = active
    ? dir === "desc"
      ? "Newest"
      : "Oldest"
    : null;
  const hint = active
    ? dateCol
      ? dir === "desc"
        ? "Newest first"
        : "Oldest first"
      : dir === "asc"
        ? "A–Z"
        : "Z–A"
    : dateCol
      ? "Sort newest / oldest"
      : "Sort A–Z / Z–A";

  return (
    <th className={`${pad} font-medium`}>
      <button
        type="button"
        onClick={() => onSort(col)}
        title={hint}
        aria-label={`${label}: ${hint}`}
        className={`inline-flex items-center gap-1.5 hover:text-desk-text ${
          active ? "text-desk-text" : "text-desk-muted"
        }`}
      >
        <span>{label}</span>
        {dateCol ? (
          dateBadge ? (
            <span
              className="rounded-md bg-desk-accent px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-desk-on-accent"
              aria-hidden
            >
              {dateBadge}
            </span>
          ) : (
            <span className="text-[11px] font-semibold text-desk-faint" aria-hidden>
              ↕
            </span>
          )
        ) : (
          <span
            className={`rounded-md px-1.5 py-0.5 text-[10px] font-bold tracking-wide ${
              active
                ? "bg-desk-accent text-desk-on-accent"
                : "border border-desk-border bg-desk-panel text-desk-text"
            }`}
            aria-hidden
          >
            {textBadge}
          </span>
        )}
      </button>
    </th>
  );
}

export function AgentGroupAppointments({
  roomId,
  canComment,
  canExport = false,
}: {
  roomId: string;
  canComment: boolean;
  /** Managers, admins, and owners may download Excel/CSV. */
  canExport?: boolean;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [period, setPeriod] = useState<Period>("today");
  const [from, setFrom] = useState(easternToday);
  const [to, setTo] = useState(easternToday);
  const [rows, setRows] = useState<AppointmentRow[]>([]);
  const [comments, setComments] = useState<AppointmentComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [sortCol, setSortCol] = useState<SortCol>("booked");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  /** Empty string = all assistants (dialers who booked appointments). */
  const [assistantFilter, setAssistantFilter] = useState("");
  /** Empty = all statuses; "__none__" = unset. */
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("");

  // While searching, always load the full agent-group list (period "all")
  // so matches are not limited to the period chip currently selected.
  const searchActive = search.trim().length > 0;
  const listPeriod: Period = searchActive ? "all" : period;
  const useCustomRange = !searchActive && period === "custom";
  const rangeOk = Boolean(from) && Boolean(to) && from <= to;

  const load = useCallback(async () => {
    if (useCustomRange && !rangeOk) return;
    setLoading(true);
    setError(null);
    const listReq = useCustomRange
      ? supabase.rpc("agent_group_appointments_range", {
          p_room: roomId,
          p_from: from,
          p_to: to,
        })
      : supabase.rpc("agent_group_appointments", {
          p_room: roomId,
          p_period: listPeriod,
        });
    const [{ data, error: listError }, { data: notes, error: notesError }] =
      await Promise.all([
        listReq,
        supabase.rpc("list_appointment_comments", { p_room: roomId }),
      ]);
    if (listError) setError(listError.message || "Could not load appointments.");
    if (notesError && !listError) {
      setError(notesError.message || "Could not load comments.");
    }
    setRows(
      ((data ?? []) as RpcRow[]).map((r) => ({
        id: r.id,
        booked_on: r.booked_on,
        created_at: r.created_at,
        policy_number: r.policy_number,
        client_name: r.client_name ?? "",
        phone: r.phone,
        appt_date: r.appt_date,
        appt_time: r.appt_time,
        appt_tz: r.appt_tz,
        status: r.status,
        status_comment: r.status_comment,
        dialer: r.booked_by ?? "",
      })),
    );
    setComments((notes ?? []) as AppointmentComment[]);
    setLoading(false);
  }, [
    supabase,
    roomId,
    listPeriod,
    useCustomRange,
    rangeOk,
    from,
    to,
  ]);

  useEffect(() => {
    void load();
  }, [load]);

  const assistants = useMemo(() => {
    const names = new Set<string>();
    for (const r of rows) {
      const name = r.dialer.trim();
      if (name) names.add(name);
    }
    return Array.from(names).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" }),
    );
  }, [rows]);

  useEffect(() => {
    if (assistantFilter && !assistants.includes(assistantFilter)) {
      setAssistantFilter("");
    }
  }, [assistants, assistantFilter]);

  const shown = useMemo(() => {
    let list = searchActive
      ? rows.filter((r) => matchesAppointmentSearch(r, search))
      : [...rows];
    if (assistantFilter) {
      list = list.filter((r) => r.dialer.trim() === assistantFilter);
    }
    if (statusFilter === "__none__") {
      list = list.filter((r) => !r.status?.trim());
    } else if (statusFilter) {
      list = list.filter((r) => r.status === statusFilter);
    }
    list.sort((a, b) => {
      const av = sortValue(a, sortCol);
      const bv = sortValue(b, sortCol);
      const cmp = DATE_COLS.has(sortCol)
        ? av.localeCompare(bv)
        : cmpText(av, bv);
      return sortDir === "asc" ? cmp : -cmp;
    });
    return list;
  }, [
    rows,
    sortCol,
    sortDir,
    search,
    searchActive,
    assistantFilter,
    statusFilter,
  ]);

  function clearSearch() {
    setSearch("");
  }

  function closeSearch() {
    setSearch("");
    setSearchOpen(false);
  }

  const exportQuery = [
    `room=${roomId}`,
    useCustomRange
      ? `from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
      : `period=${listPeriod}`,
    assistantFilter
      ? `dialer=${encodeURIComponent(assistantFilter)}`
      : null,
    statusFilter
      ? `status=${encodeURIComponent(statusFilter)}`
      : null,
  ]
    .filter(Boolean)
    .join("&");

  function toggleSort(col: SortCol) {
    if (col === sortCol) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
      return;
    }
    setSortCol(col);
    // Date/time columns start on Newest; text columns start on A–Z.
    setSortDir(DATE_COLS.has(col) ? "desc" : "asc");
  }

  async function addComment(appointmentId: string) {
    const body = (drafts[appointmentId] ?? "").trim();
    if (!body || busyId) return;
    setBusyId(appointmentId);
    setError(null);
    const { error: rpcError } = await supabase.rpc("add_appointment_comment", {
      p_appointment: appointmentId,
      p_body: body,
    });
    setBusyId(null);
    if (rpcError) {
      setError(rpcError.message || "Could not add the comment.");
      return;
    }
    setDrafts((prev) => ({ ...prev, [appointmentId]: "" }));
    await load();
  }

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 border-b border-desk-border px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap gap-1">
            {(Object.keys(PERIOD_LABELS) as Period[]).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriod(p)}
                aria-pressed={period === p}
                disabled={searchActive}
                className={`h-8 rounded-lg px-3 text-[12px] font-semibold ${
                  period === p && !searchActive
                    ? "bg-desk-accent text-desk-on-accent"
                    : "bg-desk-soft text-desk-muted hover:text-desk-text disabled:opacity-50"
                }`}
              >
                {PERIOD_LABELS[p]}
              </button>
            ))}
          </div>
          {useCustomRange && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex items-center gap-1.5 text-[12px] text-desk-muted">
                <span>From</span>
                <Input
                  type="date"
                  value={from}
                  onChange={(e) => setFrom(e.target.value)}
                  aria-label="Custom from date"
                  className="h-8 w-auto py-1"
                />
              </label>
              <label className="inline-flex items-center gap-1.5 text-[12px] text-desk-muted">
                <span>To</span>
                <Input
                  type="date"
                  value={to}
                  onChange={(e) => setTo(e.target.value)}
                  aria-label="Custom to date"
                  className="h-8 w-auto py-1"
                />
              </label>
              {!rangeOk && (
                <span className="text-[12px] text-red-700 dark:text-red-400">
                  From must be on or before To
                </span>
              )}
            </div>
          )}
        </div>
        <label className="inline-flex h-8 items-center gap-1.5">
          <span className="sr-only">Status</span>
          <select
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(e.target.value as StatusFilter)
            }
            aria-label="Filter by status"
            className="h-8 max-w-[11rem] rounded-lg border border-desk-border bg-desk-panel px-2 text-[12px] font-semibold text-desk-text"
          >
            <option value="">All statuses</option>
            <option value="__none__">No status</option>
            {APPOINTMENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex h-8 items-center gap-1.5">
          <span className="sr-only">Assistant</span>
          <select
            value={assistantFilter}
            onChange={(e) => setAssistantFilter(e.target.value)}
            aria-label="Filter by assistant"
            className="h-8 max-w-[11rem] rounded-lg border border-desk-border bg-desk-panel px-2 text-[12px] font-semibold text-desk-text"
          >
            <option value="">All assistants</option>
            {assistants.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {!searchOpen ? (
          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-[9px] bg-desk-soft px-3 text-[12px] font-semibold text-desk-text hover:bg-desk-hover"
            aria-label="Search appointments"
            title="Search Policy #, client, or phone"
          >
            <Search className="size-3.5" />
            Search
          </button>
        ) : null}
        {canExport && (!useCustomRange || rangeOk) && (
          <a
            href={`/api/appointments/export?${exportQuery}`}
            download
            className="inline-flex h-8 items-center rounded-[9px] bg-desk-accent px-3 text-[12px] font-semibold text-desk-on-accent hover:brightness-110"
          >
            Excel
          </a>
        )}
        {canExport && (!useCustomRange || rangeOk) && (
          <a
            href={`/api/appointments/export?${exportQuery}&format=csv`}
            download
            className="inline-flex h-8 items-center rounded-[9px] bg-desk-soft px-3 text-[12px] font-semibold text-desk-text hover:bg-desk-hover"
          >
            CSV
          </a>
        )}
      </div>

      {searchOpen && (
        <div className="flex items-center gap-2 border-b border-desk-border px-4 py-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-desk-muted" />
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Policy #, client name, or phone"
              aria-label="Search appointments by Policy #, client name, or phone"
              autoFocus
              className="h-10 py-2 pl-9 pr-10"
            />
            {searchActive && (
              <button
                type="button"
                onClick={clearSearch}
                className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full text-desk-muted hover:bg-desk-soft hover:text-desk-text"
                aria-label="Clear search"
                title="Clear search"
              >
                <X className="size-4" />
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={closeSearch}
            className="h-10 shrink-0 rounded-full px-3 text-[13px] font-medium text-desk-muted hover:bg-desk-soft hover:text-desk-text"
          >
            Done
          </button>
        </div>
      )}

      <p className="px-4 pt-3 text-[13px] text-desk-muted">
        {loading
          ? "Loading…"
          : searchActive
            ? `${shown.length} ${shown.length === 1 ? "match" : "matches"}`
            : assistantFilter || statusFilter
              ? `${shown.length} ${shown.length === 1 ? "appointment" : "appointments"}${
                  assistantFilter ? ` for ${assistantFilter}` : ""
                }${
                  statusFilter === "__none__"
                    ? " with no status"
                    : statusFilter
                      ? ` · ${statusFilter}`
                      : ""
                }`
              : `${shown.length} ${shown.length === 1 ? "appointment" : "appointments"}`}
      </p>

      {error && (
        <p className="px-4 pt-2 text-sm text-red-700 dark:text-red-400">{error}</p>
      )}

      {!loading && shown.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-desk-muted">
          {searchActive
            ? "No appointments match that search."
            : assistantFilter || statusFilter
              ? "No appointments match these filters in this period."
              : "No appointments in this period."}
        </p>
      ) : (
        <>
        <div className="space-y-3 px-3 pb-4 sm:hidden">
          {shown.map((r) => {
            const notes = comments.filter((c) => c.appointment_id === r.id);
            return (
              <article
                key={r.id}
                className="rounded-[12px] border border-desk-border bg-desk-panel p-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-[14px] font-semibold text-desk-text">
                      {r.client_name || "—"}
                    </p>
                    <p className="mt-0.5 text-[12px] text-desk-muted">
                      {day(r.appt_date)} · {hour(r.appt_time, r.appt_tz)}
                    </p>
                  </div>
                  <AppointmentStatusSelect
                    id={r.id}
                    initial={r.status}
                    initialComment={r.status_comment}
                  />
                </div>
                <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
                  <div>
                    <dt className="text-desk-muted">Policy</dt>
                    <dd className="text-desk-text">{r.policy_number || "—"}</dd>
                  </div>
                  <div>
                    <dt className="text-desk-muted">Dialer</dt>
                    <dd className="truncate text-desk-text">{r.dialer || "—"}</dd>
                  </div>
                  <div>
                    <dt className="text-desk-muted">Booked</dt>
                    <dd className="text-desk-text">{day(r.booked_on)}</dd>
                  </div>
                  <div>
                    <dt className="text-desk-muted">Phone</dt>
                    <dd>
                      <a
                        href={`tel:${r.phone}`}
                        className="text-desk-accent-text hover:underline"
                      >
                        {r.phone}
                      </a>
                    </dd>
                  </div>
                </dl>
                <div className="mt-3 border-t border-desk-border pt-2">
                  <p className="text-[12px] font-medium text-desk-muted">Comments</p>
                  {notes.length === 0 ? (
                    <p className="mt-1 text-[13px] text-desk-muted">No comments.</p>
                  ) : (
                    <ul className="mt-1 space-y-1">
                      {notes.map((c) => (
                        <li key={c.id} className="text-[13px] text-desk-text">
                          <span className="font-medium">{c.author_name}: </span>
                          {c.body}
                        </li>
                      ))}
                    </ul>
                  )}
                  {canComment && (
                    <div className="mt-2 flex gap-2">
                      <Input
                        aria-label="Comment"
                        value={drafts[r.id] ?? ""}
                        maxLength={2000}
                        onChange={(e) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [r.id]: e.target.value,
                          }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void addComment(r.id);
                          }
                        }}
                        placeholder="Add a comment"
                      />
                      <button
                        type="button"
                        disabled={
                          busyId === r.id || !(drafts[r.id] ?? "").trim()
                        }
                        onClick={() => void addComment(r.id)}
                        className="h-10 shrink-0 rounded-[9px] bg-desk-accent px-4 text-[13px] font-semibold text-desk-on-accent hover:brightness-110 disabled:opacity-50"
                      >
                        {busyId === r.id ? "Saving…" : "Add"}
                      </button>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
        <div className="hidden overflow-x-auto sm:block">
          <table className="w-full min-w-[860px] text-left text-[13px]">
            <thead className="border-b border-desk-border bg-desk-alt text-[12px] text-desk-muted">
              <tr>
                <SortHeader
                  col="booked"
                  label="Booked"
                  pad="px-4 py-2"
                  active={sortCol === "booked"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
                <SortHeader
                  col="policy"
                  label="Policy #"
                  pad="px-3 py-2"
                  active={sortCol === "policy"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
                <SortHeader
                  col="client"
                  label="Client name"
                  pad="px-3 py-2"
                  active={sortCol === "client"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
                <SortHeader
                  col="phone"
                  label="Phone"
                  pad="px-3 py-2"
                  active={sortCol === "phone"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
                <SortHeader
                  col="date"
                  label="Appt. date"
                  pad="px-3 py-2"
                  active={sortCol === "date"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
                <SortHeader
                  col="hour"
                  label="Hour"
                  pad="px-3 py-2"
                  active={sortCol === "hour"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
                <SortHeader
                  col="status"
                  label="Status"
                  pad="px-3 py-2"
                  active={sortCol === "status"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
                <SortHeader
                  col="dialer"
                  label="Dialer"
                  pad="px-4 py-2"
                  active={sortCol === "dialer"}
                  dir={sortDir}
                  onSort={toggleSort}
                />
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const notes = comments.filter((c) => c.appointment_id === r.id);
                return (
                  <Fragment key={r.id}>
                    <tr className="border-t border-desk-border text-desk-text">
                      <td className="whitespace-nowrap px-4 py-2">{day(r.booked_on)}</td>
                      <td className="px-3 py-2">{r.policy_number || "—"}</td>
                      <td className="px-3 py-2">{r.client_name || "—"}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <a
                          href={`tel:${r.phone}`}
                          className="text-desk-accent-text hover:underline"
                        >
                          {r.phone}
                        </a>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">{day(r.appt_date)}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        {hour(r.appt_time, r.appt_tz)}
                      </td>
                      <td className="px-3 py-2">
                        <AppointmentStatusSelect
                          id={r.id}
                          initial={r.status}
                          initialComment={r.status_comment}
                        />
                      </td>
                      <td className="px-4 py-2">{r.dialer || "—"}</td>
                    </tr>
                    <tr className="border-b border-desk-border">
                      <td colSpan={8} className="bg-desk-alt px-4 py-2">
                        <p className="text-[12px] font-medium text-desk-muted">Comments</p>
                        {notes.length === 0 ? (
                          <p className="mt-1 text-[13px] text-desk-muted">No comments.</p>
                        ) : (
                          <ul className="mt-1 space-y-1">
                            {notes.map((c) => (
                              <li key={c.id} className="text-[13px] text-desk-text">
                                <span className="font-medium">{c.author_name}: </span>
                                {c.body}
                              </li>
                            ))}
                          </ul>
                        )}
                        {canComment && (
                          <div className="mt-2 flex gap-2">
                            <Input
                              aria-label="Comment"
                              value={drafts[r.id] ?? ""}
                              maxLength={2000}
                              onChange={(e) =>
                                setDrafts((prev) => ({
                                  ...prev,
                                  [r.id]: e.target.value,
                                }))
                              }
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void addComment(r.id);
                                }
                              }}
                              placeholder="Add a comment"
                            />
                            <button
                              type="button"
                              disabled={
                                busyId === r.id || !(drafts[r.id] ?? "").trim()
                              }
                              onClick={() => void addComment(r.id)}
                              className="h-10 shrink-0 rounded-[9px] bg-desk-accent px-4 text-[13px] font-semibold text-desk-on-accent hover:brightness-110 disabled:opacity-50"
                            >
                              {busyId === r.id ? "Saving…" : "Add"}
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      )}
    </div>
  );
}
