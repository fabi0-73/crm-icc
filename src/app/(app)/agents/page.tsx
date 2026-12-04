import Link from "next/link";
import { requireRole } from "@/lib/auth";
import { CreateAgentButton } from "@/components/CreateAgentButton";
import { Avatar } from "@/components/Avatar";
import { PageHeader } from "@/components/ui/PageHeader";

export default async function AgentsPage() {
  const { supabase } = await requireRole(["admin"]);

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

  return (
    <div className="mx-auto h-full max-w-3xl overflow-y-auto bg-paper sm:border-x sm:border-line">
      <PageHeader title="Agents" actions={<CreateAgentButton />} />
      <ul>
        {(agents ?? []).map((a) => (
          <li key={a.id} className="border-b border-line">
            <Link
              href={`/agents/${a.id}`}
              className="flex items-center gap-3 px-3 py-3 hover:bg-mist"
            >
              <Avatar name={a.display_name} userId={a.user_id} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-ink">
                  {a.display_name}
                </p>
                <p className="text-xs capitalize text-muted">{a.status}</p>
              </div>
              {countByAgent.has(a.id) && (
                <span className="shrink-0 text-xs tabular-nums text-muted">
                  <span title="Booked today (12:00 AM–12:00 AM US Eastern)">
                    {countByAgent.get(a.id)} today
                  </span>
                </span>
              )}
            </Link>
          </li>
        ))}
        {(agents ?? []).length === 0 && (
          <li className="px-4 py-10 text-center text-sm text-muted">
            No agents yet
          </li>
        )}
      </ul>
    </div>
  );
}
