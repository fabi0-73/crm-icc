import Link from "next/link";
import { notFound } from "next/navigation";
import { requireRole } from "@/lib/auth";
import { AgentGroupAppointments } from "@/components/AgentGroupAppointments";
import { BackIcon } from "@/components/icons";

/**
 * Appointments booked in one agent group. Admins, managers, assistants,
 * the agent, and under agents can open the list and set each status.
 */
export default async function AgentGroupAppointmentsPage({
  params,
}: {
  params: Promise<{ roomId: string }>;
}) {
  const { roomId } = await params;
  const { supabase, profile } = await requireRole([
    "admin",
    "manager",
    "assistant",
    "agent",
    "under_agent",
    "leader",
  ]);

  const { data: allowed } = await supabase.rpc("can_review_agent_group", {
    p_room: roomId,
  });
  if (!allowed) notFound();

  const { data: room } = await supabase
    .from("rooms")
    .select("id, name, type")
    .eq("id", roomId)
    .maybeSingle<{ id: string; name: string; type: string }>();
  if (!room || room.type !== "agent_workspace") notFound();

  const canExport =
    profile.role === "admin" ||
    profile.role === "owner" ||
    profile.role === "manager";

  return (
    <div className="h-full overflow-y-auto bg-desk-page">
      <div className="border-b border-desk-border bg-desk-alt px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <Link
          href={`/rooms/${roomId}`}
          className="inline-flex items-center gap-1 text-[13px] font-semibold text-desk-accent-text hover:brightness-110"
        >
          <BackIcon size={15} /> {room.name}
        </Link>
        <h1 className="mt-1 text-[20px] font-bold text-desk-text">Appointments</h1>
        <p className="text-[13px] text-desk-muted">
          {canExport
            ? "Filter by period, then download Excel or CSV."
            : "Filter by period to review appointments."}
        </p>
      </div>

      <AgentGroupAppointments
        roomId={roomId}
        canComment={profile.role === "assistant"}
        canExport={canExport}
      />
    </div>
  );
}
