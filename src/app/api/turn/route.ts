import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

/**
 * Authenticated ICE servers. TURN user/pass stay off NEXT_PUBLIC so they
 * are not baked into the static JS bundle. Logged-in callers still receive
 * them for WebRTC (required); anonymous scrapers do not.
 */
export async function GET() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  }

  const servers: RTCIceServer[] = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
  ];

  const host = process.env.TURN_HOST || process.env.NEXT_PUBLIC_TURN_HOST;
  const turnUser = process.env.TURN_USER || process.env.NEXT_PUBLIC_TURN_USER;
  const turnPass = process.env.TURN_PASS || process.env.NEXT_PUBLIC_TURN_PASS;
  if (host && turnUser && turnPass) {
    servers.push({
      urls: [
        `turn:${host}:3478?transport=udp`,
        `turn:${host}:3478?transport=tcp`,
      ],
      username: turnUser,
      credential: turnPass,
    });
  }

  return NextResponse.json(
    { iceServers: servers },
    { headers: { "Cache-Control": "no-store" } },
  );
}
