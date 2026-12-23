import { createClient } from "@/lib/supabase/server";
import { buildXlsx, type Cell } from "@/lib/xlsx";

export const dynamic = "force-dynamic";

const PERIODS = new Set(["today", "week", "month", "all", "custom"]);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

type DayRow = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  day: string;
  work_seconds: number;
  break_seconds: number;
  break_limit_minutes: number | null;
  goal_minutes: number | null;
  goal_start_dow: number | null;
  goal_end_dow: number | null;
};

type Person = {
  user_id: string;
  full_name: string;
  public_name: string | null;
};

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

function dayLabel(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}

function monthKey(iso: string): string {
  return iso.slice(0, 7);
}

function monthLabel(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  const names = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${names[m - 1]} ${y}`;
}

function monthsBetween(d0: string, d1: string): string[] {
  const out: string[] = [];
  let [y, m] = d0.split("-").map(Number);
  const [y1, m1] = d1.split("-").map(Number);
  while (y < y1 || (y === y1 && m <= m1)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

function personName(p: Person): string {
  return p.public_name?.trim() || p.full_name;
}

function collectPeople(rows: DayRow[]): Person[] {
  const map = new Map<string, Person>();
  for (const r of rows) {
    if (!map.has(r.user_id)) {
      map.set(r.user_id, {
        user_id: r.user_id,
        full_name: r.full_name,
        public_name: r.public_name,
      });
    }
  }
  return [...map.values()].sort((a, b) =>
    a.full_name.localeCompare(b.full_name),
  );
}

function sumWork(rows: DayRow[]): number {
  return rows.reduce((n, r) => n + (r.work_seconds ?? 0), 0);
}

function easternToday(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const period = url.searchParams.get("period") ?? "today";
  const day = url.searchParams.get("day");
  const end = url.searchParams.get("end") ?? day;
  if (!PERIODS.has(period)) return new Response("Bad request", { status: 400 });
  if (
    period === "custom" &&
    (day === null || !ISO_DAY.test(day) || end === null || !ISO_DAY.test(end))
  ) {
    return new Response("Bad request", { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return new Response("Sign in first", { status: 401 });

  const { data: me } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .maybeSingle<{ role: string }>();
  if (!me || !["admin", "owner", "manager"].includes(me.role)) {
    return new Response("Forbidden", { status: 403 });
  }

  const { data, error } = await supabase.rpc("list_assistant_hour_days", {
    p_period: period,
    p_day: period === "custom" ? day : null,
    p_end_day: period === "custom" ? end : null,
  });
  if (error) return new Response("Could not load working hours", { status: 500 });

  const rows = (data ?? []) as DayRow[];
  const people = collectPeople(rows);
  const byPerson = new Map<string, DayRow[]>();
  for (const r of rows) {
    const list = byPerson.get(r.user_id) ?? [];
    list.push(r);
    byPerson.set(r.user_id, list);
  }

  let columns: { header: string; width: number }[];
  let cells: Cell[][];

  if (period === "today") {
    const dayIso = rows[0]?.day ?? easternToday();
    columns = [
      { header: "Name", width: 28 },
      { header: dayLabel(dayIso), width: 16 },
    ];
    cells = people.map((p) => [
      personName(p),
      formatSeconds(sumWork(byPerson.get(p.user_id) ?? [])),
    ]);
  } else if (period === "custom") {
    // One column per day in the selected range.
    const days = [...new Set(rows.map((r) => r.day))].sort();
    const byPersonDay = new Map<string, DayRow>();
    for (const r of rows) byPersonDay.set(`${r.user_id}:${r.day}`, r);
    columns = [
      { header: "Name", width: 28 },
      ...days.map((d) => ({ header: dayLabel(d), width: 12 })),
      { header: "Total", width: 14 },
    ];
    cells = people.map((p) => {
      const daySecs = days.map(
        (d) => byPersonDay.get(`${p.user_id}:${d}`)?.work_seconds ?? 0,
      );
      const total = daySecs.reduce((n, s) => n + s, 0);
      return [
        personName(p),
        ...daySecs.map((s) => formatSeconds(s)),
        formatSeconds(total),
      ];
    });
  } else if (period === "week") {
    const days = [...new Set(rows.map((r) => r.day))].sort();
    const start = days[0];
    const endDay = days[days.length - 1] ?? start;
    const header =
      start && endDay
        ? `Week ${dayLabel(start)}–${dayLabel(endDay)}`
        : "Week";
    columns = [
      { header: "Name", width: 28 },
      { header, width: 22 },
    ];
    cells = people.map((p) => [
      personName(p),
      formatSeconds(sumWork(byPerson.get(p.user_id) ?? [])),
    ]);
  } else if (period === "month") {
    const days = [...new Set(rows.map((r) => r.day))].sort();
    const ym = days[0] ? monthKey(days[0]) : monthKey(easternToday());
    columns = [
      { header: "Name", width: 28 },
      { header: monthLabel(ym), width: 16 },
    ];
    cells = people.map((p) => [
      personName(p),
      formatSeconds(sumWork(byPerson.get(p.user_id) ?? [])),
    ]);
  } else {
    const days = [...new Set(rows.map((r) => r.day))].sort();
    const months =
      days.length > 0
        ? monthsBetween(days[0], days[days.length - 1])
        : [monthKey(easternToday())];
    columns = [
      { header: "Name", width: 28 },
      ...months.map((ym) => ({ header: monthLabel(ym), width: 14 })),
      { header: "Total", width: 14 },
    ];
    cells = people.map((p) => {
      const mine = byPerson.get(p.user_id) ?? [];
      const byMonth = new Map<string, number>();
      for (const r of mine) {
        const k = monthKey(r.day);
        byMonth.set(k, (byMonth.get(k) ?? 0) + (r.work_seconds ?? 0));
      }
      const monthSecs = months.map((ym) => byMonth.get(ym) ?? 0);
      const total = monthSecs.reduce((n, s) => n + s, 0);
      return [
        personName(p),
        ...monthSecs.map((s) => formatSeconds(s)),
        formatSeconds(total),
      ];
    });
  }

  const span =
    period === "custom" && day && end
      ? `${day}_to_${end}`
      : period === "all"
        ? "all"
        : period;
  const name = `Working hours ${span}.xlsx`;
  const file = buildXlsx([{ name: "Working hours", columns, rows: cells }]);
  return new Response(file as BodyInit, {
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "no-store",
    },
  });
}
