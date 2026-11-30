import type { Role } from "@/lib/types";

/** Owner has the same app powers as admin. */
export function hasAdminPowers(role: Role | null | undefined): boolean {
  return role === "admin" || role === "owner";
}
