import { requireRole } from "@/lib/auth";
import { ClockStatusBoard } from "@/components/ClockStatusBoard";

/** Clock status for assistants and managers. Same audience as Users and Audit. */
export default async function ClockPage() {
  await requireRole(["admin", "manager"]);
  return <ClockStatusBoard />;
}
