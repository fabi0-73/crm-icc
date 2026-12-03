/**
 * Last CRM tab closed → set Working/Break to Off Work.
 * PresenceProvider only beacons when no other tab is still alive, and
 * skips a short grace window after a manual status change (reload race).
 */
export const dynamic = "force-dynamic";

import { createClient } from "@/lib/supabase/server";

export async function POST() {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return new Response("ok", { status: 200 });
    await supabase.rpc("assistant_went_offline");
  } catch {
    /* never fail the beacon */
  }
  return new Response("ok", { status: 200 });
}
