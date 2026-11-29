import { createClient } from "@/lib/supabase/server";

/** Best-effort: last assistant tab closed → Off Work. */
export const dynamic = "force-dynamic";

export async function POST() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return new Response("ok", { status: 200 });
  await supabase.rpc("assistant_went_offline");
  return new Response("ok", { status: 200 });
}

export async function GET() {
  return POST();
}
