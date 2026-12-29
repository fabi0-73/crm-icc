import type { SupabaseClient } from "@supabase/supabase-js";
import { RoomServiceClient } from "livekit-server-sdk";
import { publicDisplayName } from "@/lib/display-name";
import {
  SCREEN_SHARE_ROOM_ID,
  type ScreenShareExpected,
  type ScreenShareMissing,
} from "@/lib/screen-share-roster";

const TICK_MS = 20_000;
/** Time to join after clocking in, or to come back after a drop. */
const GRACE_MS = 90_000;

type Alert = { userIds: string[]; title: string; body: string; tag: string };

/**
 * While the ICC Remote session runs, notices listed people who are working
 * but not in it. Each absence alerts that person and the supervisors once.
 */
export function startScreenShareWatch(
  supabase: SupabaseClient,
  notify: (alert: Alert) => Promise<void>,
) {
  const apiKey = process.env.LIVEKIT_API_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET;
  const url = process.env.LIVEKIT_API_URL || process.env.NEXT_PUBLIC_LIVEKIT_URL;
  if (!apiKey || !apiSecret || !url) return;
  const svc = new RoomServiceClient(
    url.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:"),
    apiKey,
    apiSecret,
  );

  const homes = new Map<string, { roomId: string; video: boolean }>();
  const absentSince = new Map<string, number>();
  let running = false;
  let lastWarn = 0;

  async function home(callId: string) {
    const known = homes.get(callId);
    if (known) return known;
    const { data, error } = await supabase
      .from("call_signals")
      .select("room_id, payload")
      .eq("room_id", SCREEN_SHARE_ROOM_ID)
      .eq("call_id", callId)
      .limit(1)
      .maybeSingle<{ room_id: string; payload: { video?: boolean } | null }>();
    if (error) throw error;
    if (!data) return null;
    const found = { roomId: data.room_id, video: Boolean(data.payload?.video) };
    homes.set(callId, found);
    return found;
  }

  async function findSession() {
    const rooms = await svc.listRooms();
    let best: { callId: string; video: boolean; count: number } | null = null;
    for (const room of rooms) {
      if (!room.name.startsWith("call-") || room.numParticipants === 0) continue;
      const callId = room.name.slice(5);
      const h = await home(callId);
      if (h && (!best || room.numParticipants > best.count)) {
        best = { callId, video: h.video, count: room.numParticipants };
      }
    }
    return best;
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const [expectedRes, missingRes] = await Promise.all([
        supabase.rpc("list_screen_share_expected"),
        supabase.from("screen_share_missing").select("*"),
      ]);
      if (expectedRes.error) throw expectedRes.error;
      if (missingRes.error) throw missingRes.error;
      const recorded = (missingRes.data ?? []) as ScreenShareMissing[];
      // People on break or clocked out stay on the list without alerts.
      const working = ((expectedRes.data ?? []) as ScreenShareExpected[]).filter(
        (p) => p.work_status === "working",
      );
      const session = working.length ? await findSession() : null;
      const present = session
        ? new Set((await svc.listParticipants(`call-${session.callId}`)).map((p) => p.identity))
        : new Set<string>();
      const absent = session ? working.filter((p) => !present.has(p.user_id)) : [];
      const absentIds = new Set(absent.map((p) => p.user_id));

      for (const id of absentSince.keys()) {
        if (!absentIds.has(id)) absentSince.delete(id);
      }
      const stale = recorded
        .filter((m) => !absentIds.has(m.user_id) || m.call_id !== session?.callId)
        .map((m) => m.user_id);
      if (stale.length) {
        await supabase.from("screen_share_missing").delete().in("user_id", stale);
      }
      if (!session) return;

      const alerted = new Set(
        recorded.filter((m) => !stale.includes(m.user_id)).map((m) => m.user_id),
      );
      const now = Date.now();
      const fresh: ScreenShareMissing[] = [];
      for (const p of absent) {
        if (alerted.has(p.user_id)) continue;
        const since = absentSince.get(p.user_id) ?? now;
        absentSince.set(p.user_id, since);
        if (now - since < GRACE_MS) continue;
        fresh.push({
          user_id: p.user_id,
          call_id: session.callId,
          video: session.video,
          name: publicDisplayName(p),
          missing_since: new Date(since).toISOString(),
        });
      }
      if (!fresh.length) return;

      const { data: inserted, error } = await supabase
        .from("screen_share_missing")
        .upsert(fresh, { onConflict: "user_id", ignoreDuplicates: true })
        .select("user_id, name");
      if (error) throw error;
      const rows = (inserted ?? []) as { user_id: string; name: string }[];
      if (!rows.length) return;

      const { data: supervisors } = await supabase
        .from("profiles")
        .select("id")
        .eq("is_active", true)
        .in("role", ["admin", "owner", "manager"]);
      const supervisorIds = ((supervisors ?? []) as { id: string }[]).map((s) => s.id);

      for (const row of rows) {
        await notify({
          userIds: [row.user_id],
          title: "Screen share",
          body: "You are not in the screen share session.",
          tag: `ssm-${row.user_id}`,
        });
      }
      const names = rows.map((r) => r.name);
      await notify({
        userIds: supervisorIds.filter((id) => !rows.some((r) => r.user_id === id)),
        title: "Screen share",
        body:
          names.length === 1
            ? `${names[0]} is missing from the screen share session.`
            : `${names.join(", ")} are missing from the screen share session.`,
        tag: `ssm-${rows[0].user_id}`,
      });
    } catch (err) {
      if (Date.now() - lastWarn > 60_000) {
        lastWarn = Date.now();
        console.warn("[screen-share] watch failed:", (err as Error)?.message ?? err);
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
}
