"use server";

import { revalidatePath } from "next/cache";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { requireRole } from "@/lib/auth";
import { hasAdminPowers } from "@/lib/roles";
import { createServiceClient } from "@/lib/supabase/server";
import {
  emailToUsername,
  friendlyAuthError,
  generatePassword,
  isValidUsername,
  USERNAME_HINT,
  usernameToEmail,
} from "@/lib/username";
import {
  canResetUserPassword,
  canViewUserPassword,
  readDecryptedPassword,
  storeEncryptedPassword,
} from "@/lib/password-vault";
import { isPasswordVaultConfigured } from "@/lib/password-crypto";
import type { Role } from "@/lib/types";

export type ActionState = {
  error?: string;
  success?: string;
  /** Shown exactly once after create/reset — never stored anywhere else. */
  credentials?: { username: string; password: string };
};

/** Reveal response — password is only returned after re-auth + ACL. */
export type RevealPasswordState = {
  error?: string;
  password?: string;
  /** Seconds the UI should keep the value visible. */
  revealSeconds?: number;
};

/** What deleting an account would take with it. */
export type DeletionFootprint = {
  username: string;
  fullName: string;
  role: Role;
  /** Messages they sent, everywhere. Deleting the account deletes these. */
  messages: number;
  /** Conversations they belong to (their membership rows go). */
  memberships: number;
  /** 1:1 chats that get removed outright — a DM with one person is nothing. */
  dmRooms: number;
  /** Agent workspace that goes with them, if this is an agent account. */
  workspace: { name: string; messages: number } | null;
  /** Rooms and agents they created — these stay, ownership moves to you. */
  reassigned: number;
  /** Audit entries kept, with the actor cleared. */
  auditEntries: number;
  /** Content is at stake, so the admin has to type the username. */
  needsTypedConfirmation: boolean;
  blockedReason?: string;
};

const STAFF_ROLES: Role[] = ["admin", "manager", "assistant", "under_agent", "leader", "owner"];

/**
 * Re-open assignments closed when the account was archived, unless that
 * assistant already has a live assignment to the same agent. Put them
 * back in the agent workspace chat as well.
 */
async function restoreArchivedAssignments(
  service: ReturnType<typeof createServiceClient>,
  userId: string,
) {
  const { data: closed } = await service
    .from("assignments")
    .select("id, agent_id")
    .eq("assistant_id", userId)
    .eq("removal_reason", "Account archived")
    .not("removed_at", "is", null);
  if (!closed?.length) return null;

  for (const row of closed) {
    const { data: profile } = await service
      .from("profiles")
      .select("role")
      .eq("id", userId)
      .maybeSingle();
    const { data: live } = await service
      .from("assignments")
      .select("id, agent_id")
      .eq("assistant_id", userId)
      .is("removed_at", null);
    const liveRows = live ?? [];
    if (liveRows.some((item) => item.agent_id === row.agent_id)) continue;
    if (
      (profile?.role === "under_agent" || profile?.role === "leader") &&
      liveRows.length > 0
    ) {
      continue;
    }

    const { error } = await service
      .from("assignments")
      .update({ removed_at: null, removed_by: null, removal_reason: null })
      .eq("id", row.id);
    if (error) return error.message;

    const { data: room } = await service
      .from("rooms")
      .select("id")
      .eq("agent_id", row.agent_id)
      .eq("type", "agent_workspace")
      .maybeSingle();
    if (!room) continue;
    await service.from("room_members").upsert(
      {
        room_id: room.id,
        user_id: userId,
        can_view_history_from: null,
      },
      { onConflict: "room_id,user_id" },
    );
  }
  return null;
}

/** Put an admin or owner back on every agent workspace. */
async function addToAllAgentWorkspaces(
  service: ReturnType<typeof createServiceClient>,
  userId: string,
  asRoomAdmin: boolean,
) {
  const { data: rooms } = await service
    .from("rooms")
    .select("id")
    .eq("type", "agent_workspace");
  if (!rooms?.length) return;
  await service.from("room_members").upsert(
    rooms.map((room) => ({
      room_id: room.id,
      user_id: userId,
      role: asRoomAdmin ? "admin" : "member",
      can_view_history_from: null,
    })),
    { onConflict: "room_id,user_id" },
  );
}

export async function createUserAccount(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  // Admins create any staff role (incl. managers); managers create only
  // regular assistants. (#2 / #3)
  const { profile: actor } = await requireRole(["admin", "manager"]);

  const fullName = String(formData.get("full_name") ?? "").trim();
  const username = String(formData.get("username") ?? "").trim().toLowerCase();
  const role = String(formData.get("role") ?? "") as Role;

  if (actor.role === "manager" && role !== "assistant") {
    return { error: "Managers can only create assistant accounts." };
  }
  let password = String(formData.get("password") ?? "").trim();

  if (!fullName || !username) {
    return { error: "Name and username are required." };
  }
  if (!isValidUsername(username)) {
    return { error: `Invalid username. ${USERNAME_HINT}` };
  }
  if (!STAFF_ROLES.includes(role)) {
    return { error: "Invalid role. Agent accounts are created via Agents." };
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
      error: friendlyAuthError(createError?.message, "Failed to create user."),
    };
  }

  const userId = created.user.id;

  const { error: profileError } = await service.from("profiles").insert({
    id: userId,
    full_name: fullName,
    role,
    is_active: true,
  });

  if (profileError) {
    await service.auth.admin.deleteUser(userId);
    return { error: profileError.message };
  }

  try {
    await storeEncryptedPassword(service, userId, password);
  } catch {
    // Auth account exists; vault is best-effort. Admin can reset later.
  }

  if (role === "admin" || role === "owner") {
    await addToAllAgentWorkspaces(service, userId, role === "owner");
  }

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.created",
    target_type: "profile",
    target_id: userId,
    metadata: { username, role, full_name: fullName },
  });

  // Deliberately no revalidatePath here: it refreshes the route, which
  // remounts this form and wipes the one-time password off the screen.
  // The list refreshes when the admin closes the dialog.
  return {
    success: `${fullName} can sign in now. Share these — the password isn't shown again:`,
    credentials: { username, password },
  };
}

export async function resetUserPassword(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  // Admins/owners reset broadly; managers may reset assistants only.
  const { profile: actor } = await requireRole(["admin", "manager"]);
  const userId = String(formData.get("user_id") ?? "");
  if (!userId) return { error: "Missing user." };
  if (userId === actor.id) {
    // An admin password reset ends every session that user has — including
    // the one clicking the button.
    return {
      error: "Change your own password from Account instead.",
    };
  }

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }

  const { data: targetProfile } = await service
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle();
  if (!targetProfile) return { error: "User not found." };
  if (!canResetUserPassword(actor.role, targetProfile.role as Role)) {
    return { error: "You cannot reset this person's password." };
  }

  const { data: target, error: fetchError } =
    await service.auth.admin.getUserById(userId);
  if (fetchError || !target.user) return { error: "User not found." };

  const password = generatePassword();
  const { error } = await service.auth.admin.updateUserById(userId, {
    password,
  });
  if (error) return { error: error.message };

  const { error: revokeError } = await service.rpc("revoke_user_sessions", {
    p_user: userId,
  });
  if (revokeError) {
    return { error: `Password was changed, but open sessions could not be ended: ${revokeError.message}` };
  }

  try {
    await storeEncryptedPassword(service, userId, password);
  } catch {
    // Login was reset; vault write failed — still return credentials once.
  }

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.password_reset",
    target_type: "profile",
    target_id: userId,
    metadata: {},
  });

  revalidatePath("/admin/users");
  return {
    success: "New password set — the old one stopped working. Share it now:",
    credentials: {
      username: emailToUsername(target.user.email ?? ""),
      password,
    },
  };
}

const REVEAL_WINDOW_MS = 15 * 60 * 1000;
const REVEAL_MAX_PER_WINDOW = 10;
const REVEAL_SECONDS = 30;

/**
 * Decrypt and return a vaulted password after the viewer re-enters their
 * own password. Never included in the Users list payload.
 */
export async function revealUserPassword(
  _prev: RevealPasswordState,
  formData: FormData,
): Promise<RevealPasswordState> {
  const { profile: actor } = await requireRole(["admin", "manager"]);
  const userId = String(formData.get("user_id") ?? "");
  const confirmPassword = String(formData.get("confirm_password") ?? "");

  if (!userId) return { error: "Missing user." };
  if (!confirmPassword) {
    return { error: "Enter your own password to confirm." };
  }
  if (!isPasswordVaultConfigured()) {
    return {
      error:
        "Password viewing is not configured on this server yet. Reset the password instead.",
    };
  }

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return {
      error: friendlyAuthError((e as Error).message, "Server misconfigured."),
    };
  }

  const { data: target } = await service
    .from("profiles")
    .select("id, role, full_name, is_active, deletion_completed_at")
    .eq("id", userId)
    .maybeSingle();
  if (!target || target.deletion_completed_at) {
    return { error: "User not found." };
  }
  if (!canViewUserPassword(actor.role, target.role as Role)) {
    return { error: "You cannot view this person's password." };
  }

  // Rate limit: count recent reveal *attempts* for this actor (no passwords).
  const since = new Date(Date.now() - REVEAL_WINDOW_MS).toISOString();
  const { count } = await service
    .from("password_reveal_events")
    .select("*", { count: "exact", head: true })
    .eq("actor_id", actor.id)
    .gte("created_at", since);
  if ((count ?? 0) >= REVEAL_MAX_PER_WINDOW) {
    return {
      error: "Too many password reveals. Wait a few minutes and try again.",
    };
  }

  // Count this attempt before re-auth so wrong passwords still rate-limit.
  await service.from("password_reveal_events").insert({
    actor_id: actor.id,
  });

  // Re-auth the viewer without touching their cookie session.
  const { data: actorAuth } = await service.auth.admin.getUserById(actor.id);
  const actorEmail = actorAuth.user?.email;
  if (!actorEmail) return { error: "Could not verify your account." };

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anon) return { error: "Server misconfigured." };
  const verifier = createSupabaseClient(url, anon, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { error: authError } = await verifier.auth.signInWithPassword({
    email: actorEmail,
    password: confirmPassword,
  });
  if (authError) {
    return { error: "Wrong password. Try again." };
  }
  await verifier.auth.signOut();

  let plaintext: string | null;
  try {
    plaintext = await readDecryptedPassword(service, userId);
  } catch {
    return { error: "Could not read the stored password. Reset it instead." };
  }
  if (!plaintext) {
    return {
      error:
        "No recoverable password yet. It will be saved the next time they sign in, or use Reset password now.",
    };
  }

  // Audit only successful reveals (never log the password itself).
  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.password_revealed",
    target_type: "profile",
    target_id: userId,
    metadata: {},
  });

  return { password: plaintext, revealSeconds: REVEAL_SECONDS };
}

export async function deactivateUser(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { profile: actor } = await requireRole(["admin"]);
  const userId = String(formData.get("user_id") ?? "");

  if (!userId) return { error: "Missing user." };
  if (userId === actor.id) return { error: "You cannot archive yourself." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }

  const { error } = await service
    .from("profiles")
    .update({ is_active: false })
    .eq("id", userId);

  if (error) return { error: error.message };

  // Ban so existing sessions stop working immediately. If this fails the
  // account would be half-deactivated (locked out of the app, still able
  // to hold a session), so put the profile back and report it.
  const { error: banError } = await service.auth.admin.updateUserById(userId, {
    ban_duration: "876000h",
  });
  if (banError) {
    await service.from("profiles").update({ is_active: true }).eq("id", userId);
    return { error: `Could not archive: ${banError.message}` };
  }

  // Free under_agent / leader assignment slots and demote room-admin so
  // groups are not stuck with an inactive sole admin.
  await service
    .from("assignments")
    .update({
      removed_at: new Date().toISOString(),
      removal_reason: "Account archived",
    })
    .eq("assistant_id", userId)
    .is("removed_at", null);

  await service
    .from("room_members")
    .update({ role: "member" })
    .eq("user_id", userId)
    .eq("role", "admin");

  // Stop lock-screen pushes for a closed account (login is already banned).
  await service.from("push_subscriptions").delete().eq("user_id", userId);

  const { error: clockError } = await service.rpc("clock_out_user_office", {
    p_user: userId,
  });
  if (clockError) {
    return { error: `Account archived, but Office clock-out failed: ${clockError.message}` };
  }

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.deactivated",
    target_type: "profile",
    target_id: userId,
    metadata: {},
  });

  revalidatePath("/admin/users");
  return { success: "User archived." };
}

export async function reactivateUser(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { profile: actor } = await requireRole(["admin"]);
  const userId = String(formData.get("user_id") ?? "");
  if (!userId) return { error: "Missing user." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }

  const { data: target } = await service
    .from("profiles")
    .select("deletion_completed_at, deletion_requested_at")
    .eq("id", userId)
    .maybeSingle();
  if (target?.deletion_completed_at) {
    return {
      error:
        "This deletion is finished. The login was removed and cannot be restored.",
    };
  }

  const { error } = await service
    .from("profiles")
    .update({ is_active: true, deletion_requested_at: null })
    .eq("id", userId);

  if (error) return { error: error.message };

  // Without a successful unban the profile would read "Active" while the
  // person still cannot sign in.
  const { error: unbanError } = await service.auth.admin.updateUserById(
    userId,
    { ban_duration: "none" },
  );
  if (unbanError) {
    await service
      .from("profiles")
      .update({
        is_active: false,
        deletion_requested_at: target?.deletion_requested_at ?? null,
      })
      .eq("id", userId);
    return { error: `Could not reactivate: ${unbanError.message}` };
  }

  const { data: revived } = await service
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle();
  if (revived?.role === "admin" || revived?.role === "owner") {
    await addToAllAgentWorkspaces(service, userId, revived.role === "owner");
  }

  const assignmentError = await restoreArchivedAssignments(service, userId);
  if (assignmentError) {
    return { error: `Account is active, but an assignment could not be restored: ${assignmentError}` };
  }

  if (target?.deletion_requested_at) {
    const { data: agent } = await service
      .from("agents")
      .select("id")
      .eq("user_id", userId)
      .maybeSingle();
    if (agent) {
      await service.from("agents").update({ status: "active" }).eq("id", agent.id);
    }
    const reopen = service
      .from("assignments")
      .update({ removed_at: null, removed_by: null, removal_reason: null })
      .eq("removal_reason", "Account deletion requested");
    await (agent
      ? reopen.or(`assistant_id.eq.${userId},agent_id.eq.${agent.id}`)
      : reopen.eq("assistant_id", userId));
  }

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.reactivated",
    target_type: "profile",
    target_id: userId,
    metadata: {},
  });

  revalidatePath("/admin/users");
  const cancelling = String(formData.get("intent") ?? "") === "cancel-deletion";
  return {
    success: cancelling
      ? "Deletion request cancelled. They can sign in again."
      : "User reactivated.",
  };
}

/**
 * Finishes a deletion the person already started. Removes the login,
 * phone, and profile photo. Messages stay in the rooms under their name.
 */
export async function finishAccountDeletion(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { profile: actor } = await requireRole(["admin"]);
  const userId = String(formData.get("user_id") ?? "");
  if (!userId) return { error: "Missing user." };
  if (userId === actor.id) return { error: "You cannot finish your own deletion." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }

  const { data: target } = await service
    .from("profiles")
    .select("deletion_requested_at, deletion_completed_at")
    .eq("id", userId)
    .maybeSingle();
  if (!target) return { error: "That account no longer exists." };
  if (!target.deletion_requested_at) {
    return { error: "This person has not asked to delete their account." };
  }
  if (target.deletion_completed_at) {
    return { error: "This deletion is already finished." };
  }

  const { error: authError } = await service.auth.admin.updateUserById(userId, {
    email: `deleted.${userId}@iccdesk.invalid`,
    password: generatePassword(),
    email_confirm: true,
    ban_duration: "876000h",
    user_metadata: {},
  });
  if (authError) return { error: `Could not remove the login: ${authError.message}` };

  const { error } = await service
    .from("profiles")
    .update({
      phone: null,
      avatar_url: null,
      is_active: false,
      deletion_completed_at: new Date().toISOString(),
    })
    .eq("id", userId);
  if (error) return { error: error.message };

  const prefix = `users/${userId}`;
  const { data: files } = await service.storage.from("avatars").list(prefix);
  const keys = (files ?? []).map((file) => `${prefix}/${file.name}`);
  if (keys.length) await service.storage.from("avatars").remove(keys);

  await service.from("push_subscriptions").delete().eq("user_id", userId);

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.deletion_completed",
    target_type: "profile",
    target_id: userId,
    metadata: { messages_kept: true },
  });

  revalidatePath("/admin/users");
  return {
    success:
      "Login removed. Their messages stay in the rooms under their name.",
  };
}

/* ── Account deletion ─────────────────────────────────────────────────
 *
 * Deactivation stays the right answer for someone who has left: it keeps
 * their history readable. Deletion is for the other case — typos,
 * duplicates, leftover demo accounts — and has to be honest about what
 * it destroys, because a person is referenced from nine places.
 *
 * The rule: anything that is theirs alone goes (their messages, their
 * memberships, their 1:1 chats, an agent's own workspace); anything
 * shared stays, with "created by / added by" moved to the acting admin,
 * so nobody else's conversation breaks. Audit rows survive with the
 * actor cleared.
 */

type Service = ReturnType<typeof createServiceClient>;

async function countRows(
  service: Service,
  table: string,
  column: string,
  value: string,
) {
  const { count } = await service
    .from(table)
    .select("*", { count: "exact", head: true })
    .eq(column, value);
  return count ?? 0;
}

/** Rooms that stop making sense once this person is gone. */
async function roomsToRemove(service: Service, userId: string) {
  const { data: memberRows } = await service
    .from("room_members")
    .select("room_id")
    .eq("user_id", userId);
  const memberIds = (memberRows ?? []).map((r) => r.room_id);

  const dmIds: string[] = [];
  if (memberIds.length) {
    const { data: dms } = await service
      .from("rooms")
      .select("id")
      .in("id", memberIds)
      .eq("type", "dm");
    dmIds.push(...(dms ?? []).map((r) => r.id));
  }

  const { data: agent } = await service
    .from("agents")
    .select("id, display_name")
    .eq("user_id", userId)
    .maybeSingle<{ id: string; display_name: string }>();

  let workspaceId: string | null = null;
  if (agent) {
    const { data: ws } = await service
      .from("rooms")
      .select("id")
      .eq("agent_id", agent.id)
      .eq("type", "agent_workspace")
      .maybeSingle();
    workspaceId = ws?.id ?? null;
  }

  return {
    agent,
    workspaceId,
    dmIds,
    all: [...dmIds, ...(workspaceId ? [workspaceId] : [])],
  };
}

async function buildFootprint(
  service: Service,
  userId: string,
  actorId: string,
): Promise<DeletionFootprint | null> {
  const { data: profile } = await service
    .from("profiles")
    .select("full_name, role")
    .eq("id", userId)
    .maybeSingle<{ full_name: string; role: Role }>();
  if (!profile) return null;

  const { data: target } = await service.auth.admin.getUserById(userId);
  const username = emailToUsername(target?.user?.email ?? "") || "this account";

  const { agent, workspaceId, dmIds } = await roomsToRemove(service, userId);

  const [
    messages,
    memberships,
    createdRooms,
    createdAgents,
    addedBy,
    assignedBy,
    auditEntries,
    appointments,
    shiftReports,
  ] = await Promise.all([
    countRows(service, "messages", "sender_id", userId),
    countRows(service, "room_members", "user_id", userId),
    countRows(service, "rooms", "created_by", userId),
    countRows(service, "agents", "created_by", userId),
    countRows(service, "room_members", "added_by", userId),
    countRows(service, "assignments", "assigned_by", userId),
    countRows(service, "audit_logs", "actor_id", userId),
    countRows(service, "appointments", "created_by", userId),
    countRows(service, "shift_reports", "created_by", userId),
  ]);

  let workspace: DeletionFootprint["workspace"] = null;
  if (agent && workspaceId) {
    workspace = {
      name: agent.display_name,
      messages: await countRows(service, "messages", "room_id", workspaceId),
    };
  }

  let blockedReason: string | undefined;
  if (userId === actorId) {
    blockedReason = "You can't delete the account you're signed in with.";
  } else if (appointments > 0 || shiftReports > 0) {
    // Deleting their messages takes every appointment and shift report
    // posted with them (both cascade from the message). People who leave
    // are deactivated instead: the login stops, their work stays counted.
    const work = [
      appointments > 0 &&
        `${appointments} appointment${appointments === 1 ? "" : "s"}`,
      shiftReports > 0 &&
        `${shiftReports} shift report${shiftReports === 1 ? "" : "s"}`,
    ]
      .filter(Boolean)
      .join(" and ");
    blockedReason =
      `${profile.full_name} has ${work}. Deleting the account would erase them, ` +
      "so deactivate it instead: they can no longer sign in, and their work stays in the counts and the Excel.";
  } else if (hasAdminPowers(profile.role)) {
    const { count } = await service
      .from("profiles")
      .select("*", { count: "exact", head: true })
      .eq("role", "admin")
      .eq("is_active", true);
    if ((count ?? 0) <= 1) {
      blockedReason =
        "This is the last active admin — make someone else an admin first.";
    }
  }

  return {
    username,
    fullName: profile.full_name,
    role: profile.role,
    messages,
    memberships,
    dmRooms: dmIds.length,
    workspace,
    reassigned: createdRooms + createdAgents + addedBy + assignedBy,
    auditEntries,
    needsTypedConfirmation: messages > 0 || Boolean(workspace),
    blockedReason,
  };
}

/**
 * Deleting an account is irreversible, so the privilege is narrow: admins may
 * remove anyone, a manager may remove ASSISTANTS ONLY — never an admin,
 * another manager, or an agent. Returns an error string when refused.
 */
async function assertMayDeleteUser(
  service: Service,
  actorRole: Role,
  targetId: string,
): Promise<string | null> {
  if (hasAdminPowers(actorRole)) return null;
  if (actorRole !== "manager") return "You don't have access to do that.";
  const { data: target } = await service
    .from("profiles")
    .select("role")
    .eq("id", targetId)
    .maybeSingle<{ role: Role }>();
  if (!target) return "That account no longer exists.";
  if (target.role !== "assistant") {
    return "Managers can only delete assistants.";
  }
  return null;
}

/** Read-only preview for the delete dialog. */
export async function describeUserDeletion(
  userId: string,
): Promise<{ footprint?: DeletionFootprint; error?: string }> {
  const { profile: actor } = await requireRole(["admin", "manager"]);
  if (!userId) return { error: "Missing user." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return {
      error: friendlyAuthError((e as Error).message, "Server misconfigured."),
    };
  }

  const refusal = await assertMayDeleteUser(service, actor.role, userId);
  if (refusal) return { error: refusal };

  const footprint = await buildFootprint(service, userId, actor.id);
  if (!footprint) return { error: "That account no longer exists." };
  return { footprint };
}

export async function deleteUserAccount(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { profile: actor } = await requireRole(["admin", "manager"]);
  const userId = String(formData.get("user_id") ?? "");
  const typed = String(formData.get("confirm") ?? "").trim();
  if (!userId) return { error: "Missing user." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return {
      error: friendlyAuthError((e as Error).message, "Server misconfigured."),
    };
  }

  // Re-checked server-side: the UI only decides what to SHOW.
  const refusal = await assertMayDeleteUser(service, actor.role, userId);
  if (refusal) return { error: refusal };

  // Recomputed here: the dialog's numbers are a preview, not permission.
  const footprint = await buildFootprint(service, userId, actor.id);
  if (!footprint) return { error: "That account no longer exists." };
  if (footprint.blockedReason) return { error: footprint.blockedReason };
  if (
    footprint.needsTypedConfirmation &&
    typed.toLowerCase() !== footprint.username.toLowerCase()
  ) {
    return { error: `Type ${footprint.username} to confirm this deletion.` };
  }

  const { agent, all: doomedRooms } = await roomsToRemove(service, userId);

  // Rooms that go entirely: strip their contents first (only call_signals
  // cascade), keeping audit rows by detaching them from the room.
  if (doomedRooms.length) {
    await service
      .from("audit_logs")
      .update({ room_id: null })
      .in("room_id", doomedRooms);
    await service.from("messages").delete().in("room_id", doomedRooms);
    await service.from("room_members").delete().in("room_id", doomedRooms);
  }

  // Their traces in rooms other people keep using.
  const { error: msgError } = await service
    .from("messages")
    .delete()
    .eq("sender_id", userId);
  if (msgError) {
    return { error: `Could not remove their messages: ${msgError.message}` };
  }
  await service.from("room_members").delete().eq("user_id", userId);
  await service.from("assignments").delete().eq("assistant_id", userId);
  if (agent) await service.from("assignments").delete().eq("agent_id", agent.id);

  if (doomedRooms.length) {
    const { error } = await service.from("rooms").delete().in("id", doomedRooms);
    if (error) {
      return { error: `Could not remove their conversations: ${error.message}` };
    }
  }
  if (agent) {
    const { error } = await service.from("agents").delete().eq("id", agent.id);
    if (error) {
      return { error: `Could not remove the agent record: ${error.message}` };
    }
  }

  // Shared records survive; ownership moves to whoever pressed delete.
  await service.from("rooms").update({ created_by: actor.id }).eq("created_by", userId);
  await service.from("room_members").update({ added_by: actor.id }).eq("added_by", userId);
  await service.from("assignments").update({ assigned_by: actor.id }).eq("assigned_by", userId);
  await service.from("assignments").update({ removed_by: actor.id }).eq("removed_by", userId);
  await service.from("agents").update({ created_by: actor.id }).eq("created_by", userId);
  await service.from("audit_logs").update({ actor_id: null }).eq("actor_id", userId);

  const { error: profileError } = await service
    .from("profiles")
    .delete()
    .eq("id", userId);
  if (profileError) {
    return { error: `Could not delete the profile: ${profileError.message}` };
  }

  const { error: authError } = await service.auth.admin.deleteUser(userId);
  if (authError) {
    return {
      error: `Profile removed, but the login could not be deleted: ${authError.message}`,
    };
  }

  await service.from("audit_logs").insert({
    actor_id: actor.id,
    action: "user.deleted",
    target_type: "profile",
    target_id: userId,
    metadata: {
      username: footprint.username,
      full_name: footprint.fullName,
      role: footprint.role,
      messages_removed: footprint.messages,
      rooms_removed: doomedRooms.length,
    },
  });

  // No revalidatePath: it remounts the dialog's form and swallows the
  // result, so the dialog would never close. The client refreshes the
  // table once it has handled the outcome.
  return { success: `${footprint.fullName} was deleted.` };
}


/**
 * Admin renames any account. Updates the profile name and the auth
 * metadata so it shows everywhere; for an agent it also renames the agent
 * record and titles their workspace to match. (Assistants and agents
 * choose their chat-facing name themselves — see updateMyPublicName —
 * while the account name stays with the admins.)
 */
export async function renameUser(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  await requireRole(["admin"]);
  const userId = String(formData.get("user_id") ?? "");
  const fullName = String(formData.get("full_name") ?? "").trim();
  if (!userId) return { error: "Missing user." };
  if (!fullName) return { error: "Name cannot be empty." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }

  const { data: target } = await service
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .maybeSingle<{ role: Role }>();

  const { error } = await service
    .from("profiles")
    .update({ full_name: fullName })
    .eq("id", userId);
  if (error) return { error: error.message };
  await service.auth.admin.updateUserById(userId, {
    user_metadata: { full_name: fullName },
  });

  if (target?.role === "agent") {
    // The agent's name also names their workspace room.
    const { data: agent } = await service
      .from("agents")
      .select("id")
      .eq("user_id", userId)
      .maybeSingle<{ id: string }>();
    if (agent) {
      await service.from("agents").update({ display_name: fullName }).eq("id", agent.id);
    }
    revalidatePath("/agents");
  }

  revalidatePath("/admin/users");
  return { success: "Name updated." };
}

/**
 * An admin or manager renames their own account. Kept in sync with the
 * auth metadata. Assistants and agents don't rename the account — they set
 * a chat-facing name (updateMyPublicName) so admin screens keep the real
 * one; an admin renames their accounts with renameUser.
 */
export async function updateMyName(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { user } = await requireRole(["admin", "manager", "under_agent", "leader"]);
  const fullName = String(formData.get("full_name") ?? "").trim();
  if (!fullName) return { error: "Name cannot be empty." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }

  const { error } = await service
    .from("profiles")
    .update({ full_name: fullName })
    .eq("id", user.id);
  if (error) return { error: error.message };
  await service.auth.admin.updateUserById(user.id, {
    user_metadata: { full_name: fullName },
  });

  revalidatePath("/account");
  return { success: "Name updated." };
}

/**
 * Admin sets the managers responsible for an agent (zero or more).
 */
export async function setAgentManagers(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const { user } = await requireRole(["admin"]);
  const agentId = String(formData.get("agent_id") ?? "");
  const managerIds = String(formData.get("manager_ids") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!agentId) return { error: "Missing agent." };

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return { error: friendlyAuthError((e as Error).message, "Server misconfigured.") };
  }

  if (managerIds.length > 0) {
    const { data: mgrs } = await service
      .from("profiles")
      .select("id, role, is_active")
      .in("id", managerIds);
    const ok = new Set(
      (mgrs ?? [])
        .filter(
          (m: { id: string; role: Role; is_active: boolean }) =>
            m.is_active && m.role === "manager",
        )
        .map((m: { id: string }) => m.id),
    );
    if (ok.size !== managerIds.length) {
      return { error: "Pick only active managers." };
    }
  }

  const { data: previousRows } = await service
    .from("agent_managers")
    .select("manager_id")
    .eq("agent_id", agentId);
  const previousIds = (previousRows ?? []).map(
    (r: { manager_id: string }) => r.manager_id,
  );

  if (managerIds.length > 0) {
    const { error: insertError } = await service.from("agent_managers").upsert(
      managerIds.map((managerId) => ({
        agent_id: agentId,
        manager_id: managerId,
        assigned_by: user.id,
      })),
      { onConflict: "agent_id,manager_id" },
    );
    if (insertError) return { error: insertError.message };
  }

  const removedIds = previousIds.filter((id) => !managerIds.includes(id));
  if (removedIds.length > 0) {
    const { error: clearError } = await service
      .from("agent_managers")
      .delete()
      .eq("agent_id", agentId)
      .in("manager_id", removedIds);
    if (clearError) return { error: clearError.message };
  }

  // Keep agents.manager_id in sync with one of the managers (or null) so
  // anything still reading the old column sees a valid assignment.
  const { error: syncError } = await service
    .from("agents")
    .update({ manager_id: managerIds[0] ?? null })
    .eq("id", agentId);
  if (syncError) return { error: syncError.message };

  // Each manager must be IN the agent's workspace — the join table alone
  // grants nothing, and get_my_rooms is membership-keyed.
  const { data: room } = await service
    .from("rooms")
    .select("id, created_by")
    .eq("agent_id", agentId)
    .eq("type", "agent_workspace")
    .maybeSingle<{ id: string; created_by: string }>();

  if (room) {
    const next = new Set(managerIds);
    for (const managerId of managerIds) {
      await service.from("room_members").upsert(
        {
          room_id: room.id,
          user_id: managerId,
          added_by: managerId,
          can_view_history_from: null,
        },
        { onConflict: "room_id,user_id", ignoreDuplicates: true },
      );
    }
    for (const previousId of previousIds) {
      if (next.has(previousId) || previousId === room.created_by) continue;
      await service
        .from("room_members")
        .delete()
        .eq("room_id", room.id)
        .eq("user_id", previousId);
    }
  }

  revalidatePath(`/agents/${agentId}`);
  revalidatePath("/rooms", "layout");
  return {
    success:
      managerIds.length === 0
        ? "Managers cleared."
        : managerIds.length === 1
          ? "Manager assigned."
          : "Managers assigned.",
  };
}
