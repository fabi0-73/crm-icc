"use server";

import { requireProfile } from "@/lib/auth";
import { createServiceClient } from "@/lib/supabase/server";
import { friendlyAuthError } from "@/lib/username";
import { signOut } from "@/app/actions/auth";
import type { ActionState } from "@/app/actions/admin";

/**
 * The signed-in person asks to delete their account.
 * The login is banned and the profile deactivated now. Messages stay.
 * An admin later removes the login, phone, and photo.
 */
export async function requestOwnAccountDeletion(
  _prev: ActionState,
  _formData: FormData,
): Promise<ActionState> {
  const { profile } = await requireProfile();

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return {
      error: friendlyAuthError((e as Error).message, "Server misconfigured."),
    };
  }

  const { data: current } = await service
    .from("profiles")
    .select("deletion_requested_at, deletion_completed_at")
    .eq("id", profile.id)
    .maybeSingle();

  if (current?.deletion_completed_at || current?.deletion_requested_at) {
    return { error: "This account is already closed." };
  }

  const requestedAt = new Date().toISOString();
  const { error } = await service
    .from("profiles")
    .update({ is_active: false, deletion_requested_at: requestedAt })
    .eq("id", profile.id);

  if (error) return { error: error.message };

  const { error: banError } = await service.auth.admin.updateUserById(
    profile.id,
    { ban_duration: "876000h" },
  );
  if (banError) {
    await service
      .from("profiles")
      .update({ is_active: true, deletion_requested_at: null })
      .eq("id", profile.id);
    return { error: `Could not close the account: ${banError.message}` };
  }

  await service
    .from("assignments")
    .update({
      removed_at: requestedAt,
      removed_by: profile.id,
      removal_reason: "Account deletion requested",
    })
    .eq("assistant_id", profile.id)
    .is("removed_at", null);

  await service
    .from("room_members")
    .update({ role: "member" })
    .eq("user_id", profile.id)
    .eq("role", "admin");

  const { data: agent } = await service
    .from("agents")
    .select("id")
    .eq("user_id", profile.id)
    .maybeSingle();

  if (agent) {
    await service.from("agents").update({ status: "archived" }).eq("id", agent.id);
    await service
      .from("assignments")
      .update({
        removed_at: requestedAt,
        removed_by: profile.id,
        removal_reason: "Account deletion requested",
      })
      .eq("agent_id", agent.id)
      .is("removed_at", null);
  }

  await service.from("push_subscriptions").delete().eq("user_id", profile.id);

  await service.from("audit_logs").insert({
    actor_id: profile.id,
    action: "user.deletion_requested",
    target_type: "profile",
    target_id: profile.id,
    metadata: {},
  });

  await signOut();
  return { success: "Account closed." };
}
