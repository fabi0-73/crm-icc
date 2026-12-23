import type { SupabaseClient } from "@supabase/supabase-js";
import type { Role } from "@/lib/types";
import {
  decryptPassword,
  encryptPassword,
  isPasswordVaultConfigured,
} from "@/lib/password-crypto";

/**
 * Who may view whose recoverable password.
 * Managers → assistants only.
 * Admins → managers + assistants (+ agent staff roles).
 * Owners → everyone, including other owners and admins.
 */
export function canViewUserPassword(
  viewerRole: Role,
  targetRole: Role,
): boolean {
  if (viewerRole === "owner") return true;
  if (viewerRole === "admin") {
    return (
      targetRole === "manager" ||
      targetRole === "assistant" ||
      targetRole === "agent" ||
      targetRole === "under_agent" ||
      targetRole === "leader"
    );
  }
  if (viewerRole === "manager") {
    return targetRole === "assistant";
  }
  return false;
}

/** Who may reset a password for covering / vault seeding. */
export function canResetUserPassword(
  viewerRole: Role,
  targetRole: Role,
): boolean {
  return canViewUserPassword(viewerRole, targetRole);
}

/**
 * Persist an encrypted copy. No-op (returns false) if the vault key is
 * missing — Auth still works; show-password stays unavailable.
 */
export async function storeEncryptedPassword(
  service: SupabaseClient,
  userId: string,
  plaintext: string,
): Promise<boolean> {
  if (!isPasswordVaultConfigured()) return false;
  const ciphertext = encryptPassword(plaintext);
  const { error } = await service.from("password_vault").upsert(
    {
      user_id: userId,
      ciphertext,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (error) {
    // Never include plaintext in the thrown message.
    throw new Error("Could not save the recoverable password copy.");
  }
  return true;
}

export async function vaultHasPassword(
  service: SupabaseClient,
  userId: string,
): Promise<boolean> {
  const { data } = await service
    .from("password_vault")
    .select("user_id")
    .eq("user_id", userId)
    .maybeSingle();
  return Boolean(data?.user_id);
}

/** user_id → has vault entry. Never returns ciphertext. */
export async function listVaultFlags(
  service: SupabaseClient,
  userIds: string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const { data } = await service
    .from("password_vault")
    .select("user_id")
    .in("user_id", userIds);
  return new Set((data ?? []).map((r: { user_id: string }) => r.user_id));
}

export async function readDecryptedPassword(
  service: SupabaseClient,
  userId: string,
): Promise<string | null> {
  if (!isPasswordVaultConfigured()) return null;
  const { data } = await service
    .from("password_vault")
    .select("ciphertext")
    .eq("user_id", userId)
    .maybeSingle();
  if (!data?.ciphertext) return null;
  return decryptPassword(data.ciphertext);
}
