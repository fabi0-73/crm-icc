import { createClient } from "@/lib/supabase/server";
import { buildXlsx, type Cell } from "@/lib/xlsx";
import { toCsv } from "@/lib/csv";

export const dynamic = "force-dynamic";

const PERIODS = new Set(["today", "week", "month", "all", "custom"]);

type Row = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  role: string;
  working_minutes: number;
  break_minutes: number;
  off_work_minutes: number;
};

function formatMinutes(total: number): string {
  const n = Math.max(0, Math.floor(total || 0));
  if (n < 60) return `${n}m`;
  const h = Math.floor(n / 60);
  const m = n % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const period = url.searchParams.get("period") ?? "today";
  const day = url.searchParams.get("day");
  const end = url.searchParams.get("end") ?? day;
  const csv = url.searchParams.get("format") === "csv";
  if (!PERIODS.has(period)) {
    return new Response("Bad request", { status: 400 });
  }
  if (
    period === "custom" &&
    (day === null ||
      !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      end === null ||
      !/^\d{4}-\d{2}-\d{2}$/.test(end))
  ) {
    return new Response("Bad request", { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return new Response("Sign in first", { status: 401 });

  const { data, error } = await supabase.rpc("list_staff_status_totals", {
    p_period: period,
    p_day: period === "custom" ? day : null,
    p_end_day: period === "custom" ? end : null,
  });
  if (error) return new Response("Could not load time worked", { status: 500 });

  const rows = (data ?? []) as Row[];
  const columns = [
    { header: "Emer Mbiemer", width: 28 },
    { header: "Ne Pune", width: 12 },
    { header: "Ne pushim", width: 12 },
  ];
  const cells: Cell[][] = rows.map((r) => [
    r.full_name,
    formatMinutes(r.working_minutes),
    formatMinutes(r.break_minutes),
  ]);

  const span =
    period === "custom" && day && end
      ? `${day}_to_${end}`
      : period === "all"
        ? "all"
        : period;
  const base = `Koha e punes ${span}`;

  if (csv) {
    const name = `${base}.csv`;
    return new Response(toCsv(columns.map((c) => c.header), cells), {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        "Cache-Control": "no-store",
      },
    });
  }

  const file = buildXlsx([
    { name: "Koha e punes", columns, rows: cells },
  ]);
  const name = `${base}.xlsx`;
  return new Response(file as BodyInit, {
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "no-store",
    },
  });
}
