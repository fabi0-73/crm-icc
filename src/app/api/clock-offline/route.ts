/**
 * Last CRM tab closed. Marks a pending clock close.
 * A refresh clears it. After a short grace the open sessions end
 * at this moment. Working / Break / Off Work is not changed.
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
    await supabase.rpc("note_my_clock_close");
  } catch {
    /* never fail the beacon */
  }
  return new Response("ok", { status: 200 });
}
