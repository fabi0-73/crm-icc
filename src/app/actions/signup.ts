"use server";

import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { createClient, createServiceClient } from "@/lib/supabase/server";
import { AGENT_SIGNUP_CONTACT } from "@/lib/company";
import { sitePath } from "@/lib/site-url";
import {
  friendlyAuthError,
  isValidUsername,
  USERNAME_HINT,
  usernameToEmail,
} from "@/lib/username";
import type { AuthState } from "@/app/actions/auth";

/**
 * Public agent signup. Creates an agent account that can only chat with
 * Enxhi Sulaj, opens that DM, signs them in, and sends them there.
 */
export async function signUpAgent(
  _prev: AuthState,
  formData: FormData,
): Promise<AuthState> {
  const fullName = String(formData.get("full_name") ?? "").trim();
  const username = String(formData.get("username") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");

  if (!fullName || fullName.length < 2) {
    return { error: "Enter your full name." };
  }
  if (!isValidUsername(username)) {
    return { error: `Invalid username. ${USERNAME_HINT}` };
  }
  if (password.length < 8) {
    return { error: "Password must be at least 8 characters." };
  }
  if (password !== confirm) {
    return { error: "The two passwords don't match." };
  }

  let service;
  try {
    service = createServiceClient();
  } catch (e) {
    return {
      error: friendlyAuthError((e as Error).message, "Server misconfigured."),
    };
  }

  const { data: contact } = await service
    .from("profiles")
    .select("id, full_name, role, is_active")
    .eq("id", AGENT_SIGNUP_CONTACT.id)
    .maybeSingle();

  if (
    !contact?.is_active ||
    contact.full_name.trim().toLowerCase() !==
      AGENT_SIGNUP_CONTACT.fullName.toLowerCase() ||
    (contact.role !== "admin" && contact.role !== "owner")
  ) {
    return {
      error:
        "New accounts cannot be created right now. Ask an administrator for help.",
    };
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
        "Could not create that account.",
      ),
    };
  }

  const userId = created.user.id;

  const { error: profileError } = await service.from("profiles").insert({
    id: userId,
    full_name: fullName,
    role: "agent",
    is_active: true,
    contact_only_user_id: contact.id,
  });

  if (profileError) {
    await service.auth.admin.deleteUser(userId);
    return {
      error: friendlyAuthError(
        profileError.message,
        "Could not create that account.",
      ),
    };
  }

  // Agent record without a workspace — their only room is the Enxhi DM.
  const { error: agentError } = await service.from("agents").insert({
    user_id: userId,
    display_name: fullName,
    status: "active",
    created_by: contact.id,
  });
  if (agentError) {
    await service.from("profiles").delete().eq("id", userId);
    await service.auth.admin.deleteUser(userId);
    return { error: agentError.message };
  }

  const dmKey =
    [userId, contact.id].sort().join(":");
  const { data: room, error: roomError } = await service
    .from("rooms")
    .insert({
      type: "dm",
      name: "",
      dm_key: dmKey,
      created_by: userId,
    })
    .select("id")
    .single();

  if (roomError || !room) {
    await service.from("agents").delete().eq("user_id", userId);
    await service.from("profiles").delete().eq("id", userId);
    await service.auth.admin.deleteUser(userId);
    return {
      error: roomError?.message ?? "Could not open the chat with Enxhi Sulaj.",
    };
  }

  const { error: memberError } = await service.from("room_members").insert([
    {
      room_id: room.id,
      user_id: userId,
      can_view_history_from: null,
      added_by: userId,
    },
    {
      room_id: room.id,
      user_id: contact.id,
      can_view_history_from: null,
      added_by: userId,
    },
  ]);

  if (memberError) {
    await service.from("rooms").delete().eq("id", room.id);
    await service.from("agents").delete().eq("user_id", userId);
    await service.from("profiles").delete().eq("id", userId);
    await service.auth.admin.deleteUser(userId);
    return { error: memberError.message };
  }

  try {
    const { storeEncryptedPassword } = await import("@/lib/password-vault");
    await storeEncryptedPassword(service, userId, password);
  } catch {
    // Auth account exists; vault is best-effort.
  }

  await service.from("audit_logs").insert({
    actor_id: userId,
    action: "user.self_registered",
    target_type: "profile",
    target_id: userId,
    room_id: room.id,
    metadata: {
      username,
      role: "agent",
      contact_only_user_id: contact.id,
    },
  });

  const supabase = await createClient();
  const { error: signInError } = await supabase.auth.signInWithPassword({
    email: usernameToEmail(username),
    password,
  });
  if (signInError) {
    return {
      error:
        "Account created, but sign-in failed. Go back and sign in with your username.",
    };
  }

  const h = await headers();
  redirect(sitePath(`/rooms/${room.id}`, h));
}
