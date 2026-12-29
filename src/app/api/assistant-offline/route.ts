/**
 * Last CRM tab closed. Older clients may still beacon here.
 * Must NEVER punch clocks or flip Working/Break → Off Work —
 * hours run Office clock in → Office clock out only.
 */
export const dynamic = "force-dynamic";

export async function POST() {
  return new Response("ok", { status: 200 });
}
