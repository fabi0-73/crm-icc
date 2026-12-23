/**
 * Tab still open: clear a pending clock close and end other people's
 * sessions that already went stale. Does not change work status.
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
    await supabase.rpc("touch_my_clock_presence");
  } catch {
    /* presence heartbeats must not surface errors */
  }
  return new Response("ok", { status: 200 });
}
