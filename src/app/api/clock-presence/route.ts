/**
 * Tab still open: refresh this person's clock presence. The database
 * checks only this caller, and sweeps everyone at most once every 30s.
 */
export const dynamic = "force-dynamic";

import { createClient } from "@/lib/supabase/server";

export async function POST() {
  try {
    const supabase = await createClient();
    // Middleware already checked the session. The RPC uses that same JWT.
    await supabase.rpc("touch_my_clock_presence");
  } catch {
    /* presence heartbeats must not surface errors */
  }
  return new Response("ok", { status: 200 });
}
