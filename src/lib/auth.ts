import { cache } from "react";
import { createClient } from "@/lib/supabase/server";
import type { Profile, Role } from "@/lib/types";
export { hasAdminPowers } from "@/lib/roles";

/** Dedupes auth+profile within a single RSC request (layout + page). */
export const getSessionUser = cache(async () => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return { supabase, user };
});

export const getCurrentProfile = cache(async () => {
  const { supabase, user } = await getSessionUser();
  if (!user) return null;
  const { data: profile, error } = await supabase
    .from("profiles")
    .select(
      "id, full_name, role, is_active, created_at, avatar_url, public_name, contact_only_user_id",
    )
    .eq("id", user.id)
    .maybeSingle();
  // A timed-out profile read is not a deactivated account. Callers must
  // not sign the person out when the database is briefly unavailable.
  if (error) throw new Error("Profile unavailable");
  if (!profile || !profile.is_active) return null;
  return { supabase, user, profile: profile as Profile };
});

export async function requireUser() {
  const { supabase, user } = await getSessionUser();
  if (!user) throw new Error("Not authenticated");
  return { supabase, user };
}

export async function requireProfile() {
  const ctx = await getCurrentProfile();
  if (!ctx) throw new Error("Not authenticated");
  return ctx;
}

export async function requireRole(roles: Role[]) {
  const ctx = await requireProfile();
  const allowed = new Set<Role>(roles);
  // Owner inherits every gate that names admin.
  if (allowed.has("admin")) allowed.add("owner");
  if (!allowed.has(ctx.profile.role)) {
    throw new Error("Permission denied");
  }
  return ctx;
}
