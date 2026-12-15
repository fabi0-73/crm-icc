import { createClient } from "@/lib/supabase/server";
import { buildXlsx, type Cell } from "@/lib/xlsx";

export const dynamic = "force-dynamic";

const PERIODS = new Set(["today", "week", "month", "all", "custom"]);
const DOW = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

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

function signedSeconds(total: number): string {
  if (total < 0) return `-${formatSeconds(-total)}`;
  return formatSeconds(total);
}

function isoDow(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  const js = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return js === 0 ? 7 : js;
}

function dayLabel(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const period = url.searchParams.get("period") ?? "today";
  const day = url.searchParams.get("day");
  if (!PERIODS.has(period)) return new Response("Bad request", { status: 400 });
  if (period === "custom" && (day === null || !/^\d{4}-\d{2}-\d{2}$/.test(day))) {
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
  });
  if (error) return new Response("Could not load working hours", { status: 500 });

  const rows = (data ?? []) as DayRow[];
  const days = [...new Set(rows.map((r) => r.day))].sort();
  const people = new Map<string, DayRow>();
  for (const r of rows) {
    if (!people.has(r.user_id)) people.set(r.user_id, r);
  }

  const columns = [
    { header: "Name", width: 28 },
    ...days.map((d) => ({ header: `${dayLabel(d)} hours`, width: 14 })),
    { header: "Total hours", width: 14 },
    { header: "Weekly goal", width: 18 },
    { header: "Difference from goal", width: 22 },
    ...days.map((d) => ({ header: `${dayLabel(d)} break`, width: 14 })),
    ...days.map((d) => ({ header: `${dayLabel(d)} break limit`, width: 16 })),
  ];

  const byPersonDay = new Map<string, DayRow>();
  for (const r of rows) byPersonDay.set(`${r.user_id}:${r.day}`, r);

  const cells: Cell[][] = [...people.values()]
    .sort((a, b) => a.full_name.localeCompare(b.full_name))
    .map((person) => {
      const mine = days.map((d) => byPersonDay.get(`${person.user_id}:${d}`));
      const total = mine.reduce((n, r) => n + (r?.work_seconds ?? 0), 0);
      const goal = person.goal_minutes;
      const start = person.goal_start_dow;
      const end = person.goal_end_dow;
      let goalLabel = "";
      let difference: Cell = "";
      if (goal != null && start != null && end != null) {
        const nDays = end - start + 1;
        const weekSeconds = goal * 60;
        const base = Math.floor(weekSeconds / nDays);
        const rem = weekSeconds % nDays;
        let counted = 0;
        let expected = 0;
        for (const r of mine) {
          if (!r) continue;
          const dow = isoDow(r.day);
          if (dow < start || dow > end) continue;
          counted += r.work_seconds;
          expected += base + (dow - start < rem ? 1 : 0);
        }
        goalLabel = `${DOW[start]}–${DOW[end]} ${formatSeconds(goal * 60)}`;
        difference = signedSeconds(counted - expected);
      }
      return [
        person.public_name?.trim() || person.full_name,
        ...mine.map((r) => formatSeconds(r?.work_seconds ?? 0)),
        formatSeconds(total),
        goalLabel,
        difference,
        ...mine.map((r) => formatSeconds(r?.break_seconds ?? 0)),
        ...mine.map((r) =>
          r?.break_limit_minutes == null ? "" : formatSeconds(r.break_limit_minutes * 60),
        ),
      ];
    });

  const span =
    period === "custom" && day ? day : period === "all" ? "all" : period;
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
