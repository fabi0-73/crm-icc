import Link from "next/link";
import { Suspense } from "react";
import { requireRole } from "@/lib/auth";
import { CreateAgentButton } from "@/components/CreateAgentButton";
import {
  ArchiveAgentButton,
  UnarchiveAgentButton,
} from "@/components/ArchiveAgentButton";
import { NameFilter } from "@/components/NameFilter";
import { Avatar } from "@/components/Avatar";
import { PageHeader } from "@/components/ui/PageHeader";

const STATUS_FILTERS = [
  { key: "active", label: "Active" },
  { key: "archived", label: "Archived" },
  { key: "all", label: "All" },
] as const;

type StatusFilter = (typeof STATUS_FILTERS)[number]["key"];

function listHref(status: StatusFilter, q: string) {
  const params = new URLSearchParams();
  if (status !== "active") params.set("status", status);
  if (q) params.set("q", q);
  const qs = params.toString();
  return qs ? `/agents?${qs}` : "/agents";
}

export default async function AgentsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string }>;
}) {
  const { supabase } = await requireRole(["admin"]);
  const requested = await searchParams;
  const status: StatusFilter =
    requested.status === "archived" || requested.status === "all"
      ? requested.status
      : "active";
  const q = requested.q?.trim().toLowerCase() ?? "";

  const { data: agents, error } = await supabase
    .from("agents")
    .select("id, user_id, display_name, status, created_at")
    .order("display_name");

  if (error) {
    return (
      <div className="p-6 text-sm text-red-700 dark:text-red-400">{error.message}</div>
    );
  }

  const { data: counts } = await supabase.rpc("agent_appointment_counts");
  const countByAgent = new Map(
    ((counts ?? []) as { agent_id: string; appointments: number }[]).map((c) => [
      c.agent_id,
      c.appointments,
    ]),
  );

  const rows = agents ?? [];
  const matched = q
    ? rows.filter((a) => a.display_name.toLowerCase().includes(q))
    : rows;
  const tally: Record<StatusFilter, number> = {
    active: matched.filter((a) => a.status === "active").length,
    archived: matched.filter((a) => a.status === "archived").length,
    all: matched.length,
  };
  const shown = matched.filter((a) =>
    status === "all" ? true : a.status === status,
  );

  return (
    <div className="h-full overflow-y-auto bg-desk-page">
      <PageHeader title="Agents" actions={<CreateAgentButton />} />
      <div className="flex flex-wrap items-center gap-2 border-b border-desk-border bg-desk-page px-4 py-2.5">
        {STATUS_FILTERS.map((f) => {
          const selected = status === f.key;
          return (
            <Link
              key={f.key}
              href={listHref(f.key, q)}
              className={`flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold ${
                selected
                  ? "bg-desk-accent text-desk-on-accent"
                  : "border border-desk-strong text-desk-secondary hover:text-desk-text"
              }`}
              aria-current={selected ? "page" : undefined}
            >
              {f.label}
              <span
                className={`rounded-full px-1.5 text-[11px] font-bold tabular-nums ${
                  selected
                    ? "bg-desk-on-accent/15 text-desk-on-accent"
                    : "bg-desk-alt text-desk-muted"
                }`}
              >
                {tally[f.key]}
              </span>
            </Link>
          );
        })}
        <div className="ml-auto w-full sm:w-auto">
          <Suspense fallback={<div className="h-8 sm:w-56" />}>
            <NameFilter placeholder="Filter agents" />
          </Suspense>
        </div>
      </div>

      <ul className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
        {shown.map((a) => {
          const isActive = a.status === "active";
          const today = countByAgent.get(a.id) ?? 0;
          return (
            <li
              key={a.id}
              className="flex items-center gap-3 rounded-[12px] border border-desk-border bg-desk-panel p-3.5"
            >
              <Link
                href={`/agents/${a.id}`}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-lg outline-none hover:opacity-90"
              >
                <Avatar name={a.display_name} userId={a.user_id} size="xl" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-semibold text-desk-text">
                    {a.display_name}
                  </p>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="inline-flex items-center gap-1.5 text-desk-secondary">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          isActive ? "bg-desk-success" : "bg-desk-faint"
                        }`}
                      />
                      <span className="capitalize">{a.status}</span>
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
                        today > 0
                          ? "border border-desk-accent-border bg-desk-accent-soft text-desk-accent-text"
                          : "border border-desk-strong text-desk-muted"
                      }`}
                      title="Booked today (US Eastern)"
                    >
                      {today} today
                    </span>
                  </div>
                </div>
              </Link>
              {isActive ? (
                <ArchiveAgentButton agentId={a.id} name={a.display_name} />
              ) : a.status === "archived" ? (
                <UnarchiveAgentButton agentId={a.id} name={a.display_name} />
              ) : null}
            </li>
          );
        })}
        {shown.length === 0 && (
          <li className="col-span-full px-2 py-10 text-center text-sm text-desk-muted">
            {q
              ? "No agents match that filter."
              : status === "archived"
                ? "No archived agents."
                : "No active agents."}
          </li>
        )}
      </ul>
    </div>
  );
}
