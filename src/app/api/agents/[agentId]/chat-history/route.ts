import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { hasAdminPowers } from "@/lib/roles";
import type { Role } from "@/lib/types";

/**
 * Admin or owner: soft-delete every message in this agent's workspace.
 * Anyone else gets 403. Other agents and other tables are not touched.
 */
export const dynamic = "force-dynamic";

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ agentId: string }> },
) {
  const { agentId } = await context.params;
  if (!/^[0-9a-f-]{36}$/i.test(agentId)) {
    return NextResponse.json({ error: "Bad request" }, { status: 400 });
  }

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role, is_active")
    .eq("id", user.id)
    .maybeSingle<{ role: string; is_active: boolean }>();
  if (!profile?.is_active) {
    return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  }
  if (!hasAdminPowers(profile.role as Role)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { error } = await supabase.rpc("delete_agent_chat_history", {
    p_agent_id: agentId,
  });
  if (error) {
    const denied =
      /permission denied|42501/i.test(error.message) ||
      error.code === "42501";
    return NextResponse.json(
      { error: error.message },
      { status: denied ? 403 : 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
