"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { AppointmentStatusSelect } from "@/components/AppointmentStatusSelect";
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
  dialer: string;
};

export type AppointmentComment = {
  id: string;
  appointment_id: string;
  author_name: string;
  body: string;
  created_at: string;
};

type Period = "today" | "week" | "month" | "all";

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
};

const DATE_COLS = new Set<SortCol>(["booked", "date", "hour"]);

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
  const hint = active
    ? dateCol
      ? dir === "desc"
        ? "Newest"
        : "Oldest"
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
        className={`inline-flex items-center gap-1 hover:text-ink ${
          active ? "text-ink" : "text-muted"
        }`}
      >
        {label}
        {active && (
          <span className="text-[10px] tabular-nums" aria-hidden>
            {dateCol ? (dir === "desc" ? "↓" : "↑") : dir === "asc" ? "A↓" : "Z↓"}
          </span>
        )}
      </button>
    </th>
  );
}

export function AgentGroupAppointments({
  roomId,
  canComment,
}: {
  roomId: string;
  canComment: boolean;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [period, setPeriod] = useState<Period>("all");
  const [rows, setRows] = useState<AppointmentRow[]>([]);
  const [comments, setComments] = useState<AppointmentComment[]>([]);
  const [loading, setLoading] = useState(true);
  const [sortCol, setSortCol] = useState<SortCol>("booked");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [{ data, error: listError }, { data: notes, error: notesError }] =
      await Promise.all([
        supabase.rpc("agent_group_appointments", {
          p_room: roomId,
          p_period: period,
        }),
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
        dialer: r.booked_by ?? "",
      })),
    );
    setComments((notes ?? []) as AppointmentComment[]);
    setLoading(false);
  }, [supabase, roomId, period]);

  useEffect(() => {
    void load();
  }, [load]);

  const shown = useMemo(() => {
    const list = [...rows];
    list.sort((a, b) => {
      const av = sortValue(a, sortCol);
      const bv = sortValue(b, sortCol);
      const cmp = DATE_COLS.has(sortCol)
        ? av.localeCompare(bv)
        : cmpText(av, bv);
      return sortDir === "asc" ? cmp : -cmp;
    });
    return list;
  }, [rows, sortCol, sortDir]);

  const exportQuery = `room=${roomId}&period=${period}`;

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
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <div className="flex flex-1 flex-wrap gap-1">
          {(Object.keys(PERIOD_LABELS) as Period[]).map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => setPeriod(p)}
              aria-pressed={period === p}
              className={`h-8 rounded-lg px-3 text-[12px] font-semibold ${
                period === p
                  ? "bg-brand-600 text-white"
                  : "bg-mist text-muted hover:text-ink"
              }`}
            >
              {PERIOD_LABELS[p]}
            </button>
          ))}
        </div>
        <a
          href={`/api/appointments/export?${exportQuery}`}
          download
          className="inline-flex h-8 items-center rounded-full bg-brand-600 px-3 text-[12px] font-semibold text-white hover:bg-brand-700"
        >
          Excel
        </a>
        <a
          href={`/api/appointments/export?${exportQuery}&format=csv`}
          download
          className="inline-flex h-8 items-center rounded-full bg-mist px-3 text-[12px] font-semibold text-ink hover:bg-line"
        >
          CSV
        </a>
      </div>

      <p className="px-4 pt-3 text-[13px] text-muted">
        {loading
          ? "Loading…"
          : `${shown.length} ${shown.length === 1 ? "appointment" : "appointments"}`}
      </p>

      {error && <p className="px-4 pt-2 text-sm text-red-700">{error}</p>}

      {!loading && shown.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-muted">
          No appointments in this period.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-left text-[13px]">
            <thead className="border-b border-line bg-mist/50 text-[12px] text-muted">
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
                    <tr className="border-t border-line text-ink">
                      <td className="whitespace-nowrap px-4 py-2">{day(r.booked_on)}</td>
                      <td className="px-3 py-2">{r.policy_number || "—"}</td>
                      <td className="px-3 py-2">{r.client_name || "—"}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        <a
                          href={`tel:${r.phone}`}
                          className="text-brand-700 hover:underline dark:text-brand-300"
                        >
                          {r.phone}
                        </a>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2">{day(r.appt_date)}</td>
                      <td className="whitespace-nowrap px-3 py-2">
                        {hour(r.appt_time, r.appt_tz)}
                      </td>
                      <td className="px-3 py-2">
                        <AppointmentStatusSelect id={r.id} initial={r.status} />
                      </td>
                      <td className="px-4 py-2">{r.dialer || "—"}</td>
                    </tr>
                    <tr className="border-b border-line">
                      <td colSpan={8} className="bg-mist/30 px-4 py-2">
                        <p className="text-[12px] font-medium text-muted">Comments</p>
                        {notes.length === 0 ? (
                          <p className="mt-1 text-[13px] text-muted">No comments.</p>
                        ) : (
                          <ul className="mt-1 space-y-1">
                            {notes.map((c) => (
                              <li key={c.id} className="text-[13px] text-ink">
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
                              className="h-10 shrink-0 rounded-full bg-brand-600 px-4 text-[13px] font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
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
      )}
    </div>
  );
}
