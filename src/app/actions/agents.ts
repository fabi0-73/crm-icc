"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth";
import { createServiceClient } from "@/lib/supabase/server";
import {
  friendlyAuthError,
  generatePassword,
  isValidUsername,
  USERNAME_HINT,
  usernameToEmail,
} from "@/lib/username";
import { storeEncryptedPassword } from "@/lib/password-vault";
import type { ActionState } from "@/app/actions/admin";
import { historyFromPreset } from "@/lib/history-presets";
import type { HistoryPreset } from "@/lib/types";

export async function createAgent(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  // Agent creation is admin-only. Managers manage assistants and are
  // assigned agents by an admin, but do not create agents. (#2)
  const { profile: actor, supabase } = await requireRole(["admin"]);

  const username = String(formData.get("username") ?? "").trim().toLowerCase();
  const displayName = String(formData.get("display_name") ?? "").trim();
  const fullName =
    String(formData.get("full_name") ?? "").trim() || displayName;
  let password = String(formData.get("password") ?? "").trim();

  if (!username || !displayName) {
    return { error: "Display name and username are required." };
  }
  if (!isValidUsername(username)) {
    return { error: `Invalid username. ${USERNAME_HINT}` };
  }
  if (password && password.length < 8) {
    return { error: "Password must be at least 8 characters." };
  }
  if (!password) password = generatePassword();

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }
  const { data: created, error: createError } =
    await service.auth.admin.createUser({
      email: usernameToEmail(username),
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName, username },
    });

  if (createError || !created.user) {
    return {
      error: friendlyAuthError(
        createError?.message,
        "Failed to create agent account.",
      ),
    };
  }

  const userId = created.user.id;

  const { error: profileError } = await service.from("profiles").insert({
    id: userId,
    full_name: fullName,
    role: "agent",
    is_active: true,
  });

  if (profileError) {
    await service.auth.admin.deleteUser(userId);
    return { error: profileError.message };
  }

  // Transactional agent + workspace room via RPC (caller's session).
  const { data: agentId, error: rpcError } = await supabase.rpc(
    "create_agent_with_room",
    { p_user_id: userId, p_display_name: displayName },
  );

  if (rpcError) {
    await service.from("profiles").delete().eq("id", userId);
    await service.auth.admin.deleteUser(userId);
    return { error: rpcError.message };
  }

  try {
    await storeEncryptedPassword(service, userId, password);
  } catch {
    // Auth account exists; vault is best-effort.
  }

  // Extra audit from service path for the auth account itself.
  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.created",
    target_type: "profile",
    target_id: userId,
    metadata: { username, role: "agent", full_name: fullName, agent_id: agentId },
  });

  // No revalidatePath — see createUserAccount: refreshing the route here
  // remounts the form and discards the one-time password.
  return {
    success: `Agent ${displayName} created. Share these — the password isn't shown again:`,
    credentials: { username, password },
  };
}

export async function archiveAgent(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { profile: actor } = await requireRole(["admin"]);
  const agentId = String(formData.get("agent_id") ?? "");
  if (!agentId) return { error: "Missing agent." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }
  const { data: agent, error: fetchError } = await service
    .from("agents")
    .select("id, user_id, display_name")
    .eq("id", agentId)
    .single();

  if (fetchError || !agent) return { error: "Agent not found." };

  const { error } = await service
    .from("agents")
    .update({ status: "archived" })
    .eq("id", agentId);

  if (error) return { error: error.message };

  const { error: profileError } = await service
    .from("profiles")
    .update({ is_active: false })
    .eq("id", agent.user_id);
  if (profileError) {
    await service.from("agents").update({ status: "active" }).eq("id", agentId);
    return { error: profileError.message };
  }

  const { error: banError } = await service.auth.admin.updateUserById(agent.user_id, {
    ban_duration: "876000h",
  });
  if (banError) {
    await service.from("profiles").update({ is_active: true }).eq("id", agent.user_id);
    await service.from("agents").update({ status: "active" }).eq("id", agentId);
    return { error: `Could not archive: ${banError.message}` };
  }

  // Archived agent accounts must not keep receiving Web Push.
  await service.from("push_subscriptions").delete().eq("user_id", agent.user_id);

  const { data: room } = await service
    .from("rooms")
    .select("id")
    .eq("agent_id", agentId)
    .eq("type", "agent_workspace")
    .maybeSingle();

  // Close assignments and drop those people from the workspace chat.
  // Leaving memberships behind made Swap show "none" while the group
  // still listed them (seen after archive → restore).
  const { data: activeAssignments } = await service
    .from("assignments")
    .select("assistant_id")
    .eq("agent_id", agentId)
    .is("removed_at", null);
  const removeUserIds = (activeAssignments ?? []).map(
    (row: { assistant_id: string }) => row.assistant_id,
  );

  await service
    .from("assignments")
    .update({
      removed_at: new Date().toISOString(),
      removed_by: actor.id,
      removal_reason: "Agent archived",
    })
    .eq("agent_id", agentId)
    .is("removed_at", null);

  if (room && removeUserIds.length > 0) {
    await service
      .from("room_members")
      .delete()
      .eq("room_id", room.id)
      .in("user_id", removeUserIds);
  }

  if (room) {
    await service.from("messages").insert({
      room_id: room.id,
      sender_id: null,
      kind: "system",
      body: `${agent.display_name} was archived`,
      metadata: { event: "agent_archived" },
    });
  }

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "agent.archived",
    target_type: "agent",
    target_id: agentId,
    metadata: { display_name: agent.display_name },
  });

  revalidatePath("/agents");
  revalidatePath(`/agents/${agentId}`);
  revalidatePath("/rooms", "layout");
  return { success: "Agent archived. The chat leaves the manager sidebar until this agent is active again." };
}

/** Restore an archived agent. The workspace chat returns with its history. */
export async function unarchiveAgent(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { profile: actor } = await requireRole(["admin"]);
  const agentId = String(formData.get("agent_id") ?? "");
  if (!agentId) return { error: "Missing agent." };

  const service = createServiceClient();
  const { data: agent, error: fetchError } = await service
    .from("agents")
    .select("id, user_id, display_name, status")
    .eq("id", agentId)
    .single();

  if (fetchError || !agent) return { error: "Agent not found." };
  if (agent.status !== "archived") return { error: "That agent is not archived." };

  const { error } = await service
    .from("agents")
    .update({ status: "active" })
    .eq("id", agentId);
  if (error) return { error: error.message };

  await service.from("profiles").update({ is_active: true }).eq("id", agent.user_id);
  const { error: unbanError } = await service.auth.admin.updateUserById(agent.user_id, {
    ban_duration: "none",
  });
  if (unbanError) {
    await service.from("agents").update({ status: "archived" }).eq("id", agentId);
    await service.from("profiles").update({ is_active: false }).eq("id", agent.user_id);
    return { error: `Could not restore: ${unbanError.message}` };
  }

  const { data: room } = await service
    .from("rooms")
    .select("id")
    .eq("agent_id", agentId)
    .eq("type", "agent_workspace")
    .maybeSingle();

  if (room) {
    const { data: staff } = await service
      .from("profiles")
      .select("id, role")
      .eq("is_active", true)
      .in("role", ["admin", "owner"]);
    if (staff?.length) {
      await service.from("room_members").upsert(
        staff.map((person) => ({
          room_id: room.id,
          user_id: person.id,
          role: person.role === "owner" ? "admin" : "member",
          can_view_history_from: null,
        })),
        { onConflict: "room_id,user_id" },
      );
    }

    const { data: closed } = await service
      .from("assignments")
      .select("id, assistant_id")
      .eq("agent_id", agentId)
      .eq("removal_reason", "Agent archived")
      .not("removed_at", "is", null);
    for (const row of closed ?? []) {
      const { data: assistant } = await service
        .from("profiles")
        .select("is_active")
        .eq("id", row.assistant_id)
        .maybeSingle();
      if (!assistant?.is_active) continue;
      const { data: assistantRole } = await service
        .from("profiles")
        .select("role")
        .eq("id", row.assistant_id)
        .maybeSingle();
      const { data: live } = await service
        .from("assignments")
        .select("id, agent_id")
        .eq("assistant_id", row.assistant_id)
        .is("removed_at", null);
      const liveRows = live ?? [];
      if (liveRows.some((item) => item.agent_id === agentId)) continue;
      if (
        (assistantRole?.role === "under_agent" || assistantRole?.role === "leader") &&
        liveRows.length > 0
      ) {
        continue;
      }
      const { error: reopenError } = await service
        .from("assignments")
        .update({ removed_at: null, removed_by: null, removal_reason: null })
        .eq("id", row.id);
      if (reopenError) return { error: reopenError.message };
      await service.from("room_members").upsert(
        {
          room_id: room.id,
          user_id: row.assistant_id,
          can_view_history_from: null,
        },
        { onConflict: "room_id,user_id" },
      );
    }

    await service.from("messages").insert({
      room_id: room.id,
      sender_id: null,
      kind: "system",
      body: `${agent.display_name} was restored`,
      metadata: { event: "agent_restored" },
    });
  }

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "agent.restored",
    target_type: "agent",
    target_id: agentId,
    metadata: { display_name: agent.display_name },
  });

  revalidatePath("/agents");
  revalidatePath(`/agents/${agentId}`);
  revalidatePath("/rooms", "layout");
  return { success: "Agent restored. The chat is back, with its history." };
}

/**
 * Admin renames an agent: the agent record and their account name. Their
 * agent group follows only while it still carries the old name, so a group
 * name an admin chose separately is kept.
 */
export async function renameAgent(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { profile: actor } = await requireRole(["admin"]);
  const agentId = String(formData.get("agent_id") ?? "");
  const name = String(formData.get("display_name") ?? "").trim().replace(/\s+/g, " ");
  if (!agentId) return { error: "Missing agent." };
  if (!name) return { error: "Name cannot be empty." };
  if (name.length > 120) return { error: "That name is too long." };

  const service = createServiceClient();
  const { data: agent } = await service
    .from("agents")
    .select("id, user_id, display_name")
    .eq("id", agentId)
    .maybeSingle<{ id: string; user_id: string; display_name: string }>();
  if (!agent) return { error: "Agent not found." };
  if (agent.display_name === name) return { success: "Name unchanged." };

  const { error } = await service
    .from("agents")
    .update({ display_name: name })
    .eq("id", agentId);
  if (error) return { error: error.message };

  await service.from("profiles").update({ full_name: name }).eq("id", agent.user_id);
  await service.auth.admin.updateUserById(agent.user_id, {
    user_metadata: { full_name: name },
  });

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "agent.renamed",
    target_type: "agent",
    target_id: agentId,
    metadata: { from: agent.display_name, to: name },
  });

  revalidatePath("/agents");
  revalidatePath(`/agents/${agentId}`);
  revalidatePath("/rooms", "layout");
  return { success: "Agent renamed." };
}

export async function swapAssistants(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { supabase } = await requireRole(["admin"]);

  const agentId = String(formData.get("agent_id") ?? "");
  const reason = String(formData.get("reason") ?? "").trim() || null;
  const removeRaw = String(formData.get("remove_ids") ?? "");
  const addUserId = String(formData.get("add_user_id") ?? "").trim();
  const preset = String(formData.get("history_preset") ?? "none") as HistoryPreset;

  if (!agentId) return { error: "Missing agent." };

  const removeIds = removeRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const groupName = String(formData.get("group_name") ?? "")
    .trim()
    .replace(/\s+/g, " ");
  const additions =
    addUserId.length > 0
      ? [
          {
            user_id: addUserId,
            history_from: historyFromPreset(preset),
            ...(groupName ? { alias: groupName } : {}),
          },
        ]
      : [];

  if (removeIds.length === 0 && additions.length === 0) {
    return { error: "Select at least one person to add or remove." };
  }

  const { error } = await supabase.rpc("swap_assistants", {
    p_agent_id: agentId,
    p_remove_ids: removeIds,
    p_additions: additions,
    p_reason: reason,
  });

  if (error) return { error: error.message };

  revalidatePath(`/agents/${agentId}`);
  revalidatePath("/rooms");
  return { success: "Assignment updated." };
}
