/**
 * Intentionally a no-op.
 *
 * Older clients still POST here on pagehide / remount / deploy reload, which
 * was forcing everyone back to Off Work and fighting Working/Break clicks.
 * Status is only changed when the user picks it in the UI.
 */
export const dynamic = "force-dynamic";

export async function POST() {
  return new Response("ok", { status: 200 });
}
