import Link from "next/link";
import { notFound } from "next/navigation";
import { requireRole } from "@/lib/auth";
import { hasAdminPowers } from "@/lib/roles";
import { SwapAssistantsButton } from "@/components/SwapAssistantsButton";
import { AgentManagerSelect } from "@/components/AgentManagerSelect";
import { DeleteAgentChatHistoryButton } from "@/components/DeleteAgentChatHistoryButton";
import { ActionForm } from "@/components/ActionForm";
import { archiveAgent, renameAgent, unarchiveAgent } from "@/app/actions/agents";
import { buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Field";
import { BackIcon } from "@/components/icons";

type Person = { id: string; full_name: string; role: string };

export default async function AgentDetailPage({
  params,
}: {
  params: Promise<{ agentId: string }>;
}) {
  const { agentId } = await params;
  const { supabase, profile: self } = await requireRole(["admin"]);
  const isAdmin = hasAdminPowers(self.role);

  const { data: agent } = await supabase
    .from("agents")
    .select("id, display_name, status, user_id, created_at")
    .eq("id", agentId)
    .maybeSingle<{
      id: string;
      display_name: string;
      status: string;
      user_id: string;
      created_at: string;
    }>();

  if (!agent) notFound();

  const { data: managers } = await supabase
    .from("profiles")
    .select("id, full_name")
    .eq("role", "manager")
    .eq("is_active", true)
    .order("full_name");
  const { data: assignedManagers } = await supabase
    .from("agent_managers")
    .select("manager_id")
    .eq("agent_id", agentId);
  const currentManagerIds = (assignedManagers ?? []).map(
    (r: { manager_id: string }) => r.manager_id,
  );
  const managerNames = (managers ?? [])
    .filter((m) => currentManagerIds.includes(m.id))
    .map((m) => m.full_name);

  const { data: room } = await supabase
    .from("rooms")
    .select("id")
    .eq("agent_id", agentId)
    .eq("type", "agent_workspace")
    .maybeSingle();

  const { data: counts } = await supabase.rpc("agent_appointment_counts");
  const appointmentCount =
    ((counts ?? []) as { agent_id: string; appointments: number }[]).find(
      (c) => c.agent_id === agentId,
    )?.appointments ?? null;

  const { data: assignments } = await supabase
    .from("assignments")
    .select("id, assistant_id, assigned_at")
    .eq("agent_id", agentId)
    .is("removed_at", null);

  const assistantIds = (assignments ?? []).map((a) => a.assistant_id);
  const { data: assignedPeople } = assistantIds.length
    ? await supabase
        .from("profiles")
        .select("id, full_name, role")
        .in("id", assistantIds)
    : { data: [] as Person[] };
  const people = (assignedPeople ?? []) as Person[];
  const assignedAssistants = people.filter(
    (a) => a.role === "assistant" || a.role === "manager",
  );
  const assignedUnder = people.filter((a) => a.role === "under_agent");
  const assignedLeaders = people.filter((a) => a.role === "leader");

  const { data: allAssistants } = await supabase
    .from("profiles")
    .select("id, full_name")
    .eq("role", "assistant")
    .eq("is_active", true)
    .order("full_name");

  const assignedSet = new Set(assistantIds);
  const availableAssistants = [
    ...(allAssistants ?? []).map((a) => ({
      id: a.id,
      full_name: a.full_name,
    })),
    ...(managers ?? [])
      .filter((m) => !assignedSet.has(m.id))
      .map((m) => ({
        id: m.id,
        full_name: m.full_name,
        label: `${m.full_name} (Manager)`,
      })),
  ].filter((a) => !assignedSet.has(a.id));

  async function availableLimited(role: "under_agent" | "leader") {
    const { data: all } = await supabase
      .from("profiles")
      .select("id, full_name")
      .eq("role", role)
      .eq("is_active", true)
      .order("full_name");
    const ids = (all ?? []).map((u) => u.id);
    const { data: busyRows } = ids.length
      ? await supabase
          .from("assignments")
          .select("assistant_id")
          .in("assistant_id", ids)
          .is("removed_at", null)
      : { data: [] as { assistant_id: string }[] };
    const busy = new Set((busyRows ?? []).map((r) => r.assistant_id));
    return (all ?? []).filter((u) => !busy.has(u.id));
  }

  const availableUnder = await availableLimited("under_agent");
  const availableLeaders = await availableLimited("leader");

  return (
    <div className="h-full overflow-y-auto">
      <div className="border-b border-line bg-paper px-4 pb-4 pt-[max(1rem,env(safe-area-inset-top))]">
        <Link
          href="/agents"
          className="inline-flex items-center gap-1 text-[13px] font-medium text-brand-600 hover:text-brand-700"
        >
          <BackIcon size={15} /> Agents
        </Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-ink">
              {agent.display_name}
            </h1>
            <p className="text-[13px] text-muted capitalize">{agent.status}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {room && (
              <Link
                href={`/rooms/${room.id}`}
                className={buttonClasses("secondary", "sm")}
              >
                Open chat
              </Link>
            )}
            {room && (
              <Link
                href={`/rooms/${room.id}/appointments`}
                className={buttonClasses("secondary", "sm")}
              >
                Appointments{appointmentCount != null ? ` (${appointmentCount})` : ""}
              </Link>
            )}
            {agent.status === "active" && (
              <SwapAssistantsButton
                agentId={agent.id}
                assigned={assignedAssistants.map((a) => ({
                  id: a.id,
                  full_name: a.full_name,
                  label: a.role === "manager" ? `${a.full_name} (Manager)` : undefined,
                }))}
                available={availableAssistants}
              />
            )}
            {agent.status === "active" && (
              <SwapAssistantsButton
                kind="under_agent"
                agentId={agent.id}
                assigned={assignedUnder.map((a) => ({
                  id: a.id,
                  full_name: a.full_name,
                }))}
                available={availableUnder.map((a) => ({
                  id: a.id,
                  full_name: a.full_name,
                }))}
              />
            )}
            {agent.status === "active" && (
              <SwapAssistantsButton
                kind="leader"
                agentId={agent.id}
                assigned={assignedLeaders.map((a) => ({
                  id: a.id,
                  full_name: a.full_name,
                }))}
                available={availableLeaders.map((a) => ({
                  id: a.id,
                  full_name: a.full_name,
                }))}
              />
            )}
          </div>
        </div>
      </div>

      <section className="p-4 space-y-4 max-w-xl">
        {isAdmin && (
          <div className="rounded-lg border border-line bg-paper p-4">
            <h2 className="text-sm font-semibold text-ink mb-3">Agent name</h2>
            <ActionForm action={renameAgent} className="space-y-2">
              <input type="hidden" name="agent_id" value={agent.id} />
              <div className="flex gap-2">
                <Input
                  name="display_name"
                  aria-label="Agent name"
                  defaultValue={agent.display_name}
                  maxLength={120}
                  required
                />
                <button type="submit" className={buttonClasses("secondary", "sm")}>
                  Save
                </button>
              </div>
              <p className="text-xs text-muted">
                This does not change the agent group name.
              </p>
            </ActionForm>
          </div>
        )}

        <div className="rounded-lg border border-line bg-paper p-4">
          <h2 className="text-sm font-semibold text-ink mb-3">Managers</h2>
          {isAdmin ? (
            <AgentManagerSelect
              agentId={agent.id}
              managers={(managers ?? []).map((m) => ({
                id: m.id,
                full_name: m.full_name,
              }))}
              currentManagerIds={currentManagerIds}
            />
          ) : (
            <p className="text-sm text-muted">
              {managerNames.length > 0
                ? managerNames.join(", ")
                : "No manager assigned."}
            </p>
          )}
        </div>

        {isAdmin && (
          <div className="rounded-lg border border-line bg-paper p-4">
            <h2 className="text-sm font-semibold text-ink mb-3">Chat history</h2>
            <DeleteAgentChatHistoryButton
              agentId={agent.id}
              agentName={agent.display_name}
            />
          </div>
        )}

        <div className="rounded-lg border border-line bg-paper p-4">
          <h2 className="text-sm font-semibold text-ink mb-3">
            Assigned assistants
          </h2>
          {assignedAssistants.length === 0 ? (
            <p className="text-sm text-muted">None assigned.</p>
          ) : (
            <ul className="space-y-2">
              {assignedAssistants.map((a) => (
                <li key={a.id} className="flex items-center justify-between text-sm">
                  <span>
                    {a.full_name}
                    {a.role === "manager" ? " (Manager)" : ""}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-lg border border-line bg-paper p-4">
          <h2 className="text-sm font-semibold text-ink mb-3">Under agents</h2>
          {assignedUnder.length === 0 ? (
            <p className="text-sm text-muted">None assigned.</p>
          ) : (
            <ul className="space-y-2">
              {assignedUnder.map((a) => (
                <li key={a.id} className="text-sm">
                  {a.full_name}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="rounded-lg border border-line bg-paper p-4">
          <h2 className="text-sm font-semibold text-ink mb-3">Leaders</h2>
          <p className="mb-3 text-xs text-muted">
            Leaders can chat in this group. They cannot book appointments.
          </p>
          {assignedLeaders.length === 0 ? (
            <p className="text-sm text-muted">None assigned.</p>
          ) : (
            <ul className="space-y-2">
              {assignedLeaders.map((a) => (
                <li key={a.id} className="text-sm">
                  {a.full_name}
                </li>
              ))}
            </ul>
          )}
        </div>

        {agent.status === "active" ? (
          <ActionForm action={archiveAgent} className="space-y-2">
            <input type="hidden" name="agent_id" value={agent.id} />
            <button
              type="submit"
              className="inline-flex h-8 items-center justify-center rounded-md border border-red-200 px-3 text-[13px] font-medium text-red-700 transition-colors hover:bg-red-50 dark:border-red-900/50 dark:text-red-300 dark:hover:bg-red-950/40"
            >
              Archive agent
            </button>
          </ActionForm>
        ) : (
          <ActionForm action={unarchiveAgent} className="space-y-2">
            <input type="hidden" name="agent_id" value={agent.id} />
            <button
              type="submit"
              className="inline-flex h-8 items-center justify-center rounded-md border border-brand-200 bg-brand-50 px-3 text-[13px] font-medium text-brand-700 transition-colors hover:bg-brand-100 dark:border-brand-900/50 dark:bg-brand-950/40 dark:text-brand-300 dark:hover:bg-brand-950/60"
            >
              Activate agent
            </button>
            <p className="text-xs text-muted">
              Restores their login. Re-assign assistants afterward if needed.
            </p>
          </ActionForm>
        )}
      </section>
    </div>
  );
}
