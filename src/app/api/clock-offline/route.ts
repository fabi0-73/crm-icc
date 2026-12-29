/**
 * Last CRM tab closed. Older clients may still beacon here.
 * note_my_clock_close only clears pending flags — never auto clock-out.
 * Hours stay open until Office clock out / group Clocked out!.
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
