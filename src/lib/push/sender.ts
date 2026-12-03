/**
 * Server-side Web Push sender.
 *
 * Runs ONCE inside the Next.js server process (started from instrumentation.ts,
 * nodejs runtime only). Messages and call invites are written to the database
 * directly by clients, so there is no server action to hook — instead this
 * subscribes to the same realtime INSERT streams the app already relies on and,
 * for each event, POSTs an encrypted Web Push (VAPID) to the recipients'
 * registered devices. That is what delivers a message/call alert to a fully
 * closed or backgrounded app; the in-app foreground pop-ups are separate.
 *
 * Deliberately best-effort and self-contained: any failure is logged and
 * swallowed so it can never take down the web server. Disabled (no-op) unless
 * the VAPID env is present.
 *
 * Message pushes are skipped for a recipient whose user_focus row says they
 * have that room open and the row is under two minutes old. Call rings are
 * unchanged. A missing table does not drop the push.
 */

import {
  createClient,
  type RealtimeChannel,
  type SupabaseClient,
} from "@supabase/supabase-js";
import webpush from "web-push";
import { publicDisplayName } from "@/lib/display-name";

type MessageRow = {
  id: string;
  room_id: string | null;
  sender_id: string | null;
  kind: string;
  body: string | null;
};

type SignalRow = {
  room_id: string;
  call_id: string;
  from_user: string;
  to_user: string;
  kind: string;
  payload: {
    fromName?: string;
    group?: boolean;
    joining?: boolean;
    reason?: string;
  } | null;
};

/** Ring dedupe + answered-call memory for missed-call pushes. */
type CallPushGate = {
  alreadyNotified: (key: string) => boolean;
  wasNotified: (key: string) => boolean;
  clearNotified: (key: string) => void;
  markAnswered: (key: string) => void;
  wasAnswered: (key: string) => boolean;
};

type PushPayload = {
  title: string;
  body: string;
  url: string;
  tag: string;
  /** Drives how the service worker presents it: a call is persistent and
   *  vibrates until dealt with, a message is a quiet one-shot. */
  type: "call" | "message";
  /** Absolute ICC logo URLs — iOS Web Push ignores relative icon paths. */
  icon: string;
  badge: string;
};

function pushOrigin(): string {
  return (
    process.env.NEXT_PUBLIC_SITE_URL || "https://chat.icenterconsult.com"
  ).replace(/\/$/, "");
}

function withIcons(payload: Omit<PushPayload, "icon" | "badge">): PushPayload {
  const origin = pushOrigin();
  return {
    ...payload,
    icon: `${origin}/icons/icon-192.png`,
    badge: `${origin}/icons/icon-96.png`,
  };
}

let started = false;

export function startPushSender(): void {
  if (started) return;

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;

  if (!url || !serviceKey || !publicKey || !privateKey) {
    console.warn(
      "[push] sender disabled — set NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, NEXT_PUBLIC_VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY",
    );
    return;
  }
  started = true;

  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:support@icenterconsult.com",
    publicKey,
    privateKey,
  );

  const supabase = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // Incoming-call invites are re-sent every ~3s (and once per invitee), so
  // dedupe by call+recipient to send exactly one ring push per person.
  const notifiedInvites = new Map<string, number>();
  // call_id:user keys we have seen an accept/answer for. Must outlive the
  // ring dedupe window — a hangup after a long call is still not a miss.
  const answeredInvites = new Map<string, number>();
  const INVITE_TTL_MS = 60_000;
  const ANSWERED_TTL_MS = 12 * 60 * 60 * 1000;
  const sweep = (map: Map<string, number>, ttl: number) => {
    const now = Date.now();
    for (const [k, ts] of map) {
      if (now - ts > ttl) map.delete(k);
    }
  };
  const alreadyNotified = (key: string): boolean => {
    sweep(notifiedInvites, INVITE_TTL_MS);
    if (notifiedInvites.has(key)) return true;
    notifiedInvites.set(key, Date.now());
    return false;
  };
  /** Did we actually ring this person for this call? Gates the missed-call
   *  replacement so we never invent one for a call they were never rung for. */
  const wasNotified = (key: string): boolean => notifiedInvites.has(key);
  const clearNotified = (key: string): void => {
    notifiedInvites.delete(key);
  };
  const markAnswered = (key: string): void => {
    sweep(answeredInvites, ANSWERED_TTL_MS);
    answeredInvites.set(key, Date.now());
  };
  const wasAnswered = (key: string): boolean => {
    sweep(answeredInvites, ANSWERED_TTL_MS);
    return answeredInvites.has(key);
  };
  const callGate: CallPushGate = {
    alreadyNotified,
    wasNotified,
    clearNotified,
    markAnswered,
    wasAnswered,
  };

  // `supabase` above stays for the database lookups and cleanup; the realtime
  // subscription gets its own disposable clients (see keepSubscribed).
  keepSubscribed({
    makeClient: () =>
      createClient(url, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      }),
    topic: "push-sender",
    onSubscribed: "sender subscribed to messages + call_signals + approvals",
    attach: (channel, live) =>
      channel
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "messages" },
          (payload) => {
            if (!live()) return;
            void onMessage(supabase, payload.new as MessageRow).catch((e) =>
              console.warn("[push] message handler failed:", e?.message ?? e),
            );
          },
        )
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "call_signals" },
          (payload) => {
            if (!live()) return;
            void onCallSignal(supabase, payload.new as SignalRow, callGate).catch(
              (e) => console.warn("[push] call handler failed:", e?.message ?? e),
            );
          },
        )
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "call_approval_requests",
          },
          (payload) => {
            if (!live()) return;
            void onCallApproval(supabase, payload.new as ApprovalRow).catch(
              (e) =>
                console.warn(
                  "[push] approval handler failed:",
                  e?.message ?? e,
                ),
            );
          },
        ),
  });
}

type ApprovalRow = {
  id: string;
  room_id: string;
  agent_user_id: string;
  assistant_id: string;
  agent_name: string;
  assistant_name: string;
  room_name: string;
  status: string;
};

/** Agent asked to call an assistant — notify that agent's managers. */
async function onCallApproval(
  supabase: SupabaseClient,
  row: ApprovalRow,
): Promise<void> {
  if (!row || row.status !== "pending") return;

  const { data: agent } = await supabase
    .from("agents")
    .select("id")
    .eq("user_id", row.agent_user_id)
    .maybeSingle();
  if (!agent?.id) return;

  const { data: managers } = await supabase
    .from("agent_managers")
    .select("manager_id")
    .eq("agent_id", agent.id);
  const ids = (managers ?? [])
    .map((m: { manager_id: string }) => m.manager_id)
    .filter(Boolean);
  if (ids.length === 0) return;

  const agentLabel = row.agent_name || "An agent";
  const assistantLabel = row.assistant_name || "an assistant";
  await sendToUsers(
    supabase,
    ids,
    withIcons({
      title: "Call approval needed",
      body: `${agentLabel} wants to call ${assistantLabel}`,
      url: `/rooms/${row.room_id}`,
      tag: `call-approval-${row.id}`,
      type: "call",
    }),
  );
}

/**
 * Keep one realtime channel subscribed through any outage, on a fresh client
 * every time it fails.
 *
 * Why a whole new client: in realtime-js 2.110, removeChannel() only drops a
 * channel when the server acknowledges the unsubscribe — which a dead socket
 * never does — and client.channel(topic) hands back the channel already
 * registered under that topic. Retrying on the same client therefore reused
 * the dead channel forever and stacked another copy of its handlers each time
 * (so a recovery would have sent duplicate pushes). That is what left push
 * down after a realtime restart on 2026-09-18; the reboot earlier that night
 * had shown the other half — a join refused at startup is never retried.
 *
 * Every attempt gets a generation number. Statuses and events from a client
 * that has been replaced are ignored (`live()` is false), so an old socket can
 * neither schedule a retry nor deliver a second copy of an event.
 */
export function keepSubscribed(opts: {
  makeClient: () => SupabaseClient;
  topic: string;
  /** Logged (after "[push] ") each time the channel is subscribed. */
  onSubscribed: string;
  /** Add listeners to a fresh channel; handlers should check `live()`. */
  attach: (channel: RealtimeChannel, live: () => boolean) => RealtimeChannel;
}): { current: () => SupabaseClient | null; stop: () => void } {
  let client: SupabaseClient | null = null;
  let generation = 0;
  let subscribed = false;
  let attempt = 0;
  let resetTimer: ReturnType<typeof setTimeout> | null = null;

  const retire = () => {
    const old = client;
    client = null;
    if (!old) return;
    // Never awaited: on a dead socket these only settle after their timeouts.
    void old.removeAllChannels().catch(() => {});
    void Promise.resolve(old.realtime.disconnect()).catch(() => {});
  };

  const scheduleReset = (why: string) => {
    if (resetTimer) return; // one reset per failure, however it's reported
    attempt += 1;
    const delay = Math.min(30_000, 2_000 * 2 ** (attempt - 1));
    console.warn(
      `[push] realtime ${why}; reconnecting in ${delay / 1000}s (attempt ${attempt})`,
    );
    resetTimer = setTimeout(connect, delay);
  };

  function connect() {
    resetTimer = null;
    // Advance the generation BEFORE retiring the old client: removing its
    // channel reports CLOSED, which must already count as stale.
    const mine = ++generation;
    retire();
    const live = () => mine === generation;
    subscribed = false;
    const fresh = opts.makeClient();
    client = fresh;
    opts.attach(fresh.channel(opts.topic), live).subscribe((status) => {
      if (!live()) return;
      if (status === "SUBSCRIBED") {
        // The library does recover some socket drops by itself; then a
        // pending reset would only cause a needless gap.
        if (resetTimer) clearTimeout(resetTimer);
        resetTimer = null;
        subscribed = true;
        attempt = 0;
        console.log(`[push] ${opts.onSubscribed}`);
        return;
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        subscribed = false;
        scheduleReset(status);
      }
    });
  }

  // Safety net for a connection that goes quiet without reporting anything.
  const watchdog = setInterval(() => {
    if (!subscribed && !resetTimer) scheduleReset("not subscribed (watchdog)");
  }, 60_000);
  watchdog.unref?.();

  connect();

  return {
    current: () => client,
    stop: () => {
      clearInterval(watchdog);
      if (resetTimer) clearTimeout(resetTimer);
      resetTimer = null;
      generation += 1;
      retire();
    },
  };
}

/** Open-and-focused rows older than this are a closed or crashed tab. */
const FOCUS_FRESH_MS = 2 * 60 * 1000;

/**
 * Recipients currently looking at this room. Empty on any error so a
 * missing migration still notifies everyone.
 */
async function usersFocusedOnRoom(
  supabase: SupabaseClient,
  userIds: string[],
  roomId: string,
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  try {
    const since = new Date(Date.now() - FOCUS_FRESH_MS).toISOString();
    const { data, error } = await supabase
      .from("user_focus")
      .select("user_id")
      .in("user_id", userIds)
      .eq("room_id", roomId)
      .gte("updated_at", since);
    if (error) {
      console.warn("[push] user_focus lookup skipped:", error.message);
      return new Set();
    }
    return new Set((data ?? []).map((r: { user_id: string }) => r.user_id));
  } catch (err) {
    console.warn(
      "[push] user_focus lookup skipped:",
      err instanceof Error ? err.message : err,
    );
    return new Set();
  }
}

/** New chat message → push everyone in the room except the sender. */
async function onMessage(
  supabase: SupabaseClient,
  msg: MessageRow,
): Promise<void> {
  if (!msg?.room_id || !msg.sender_id) return;
  // Only human messages ring; system rows (call-started/ended, "group created")
  // must not push.
  if (msg.kind !== "text" && msg.kind !== "file") return;

  // Fetch membership + display fields together so the push leaves as soon as
  // possible after the INSERT (no sequential round-trips). Include the
  // per-group alias so assistants show under the name assigned in that room.
  const [{ data: members }, { data: sender }, { data: room }, { data: aliasRow }] =
    await Promise.all([
      supabase
        .from("room_members")
        .select("user_id")
        .eq("room_id", msg.room_id),
      supabase
        .from("profiles")
        .select("full_name, public_name, role")
        .eq("id", msg.sender_id)
        .maybeSingle(),
      supabase
        .from("rooms")
        .select("name, type, own_messages_only")
        .eq("id", msg.room_id)
        .maybeSingle(),
      supabase
        .from("room_member_aliases")
        .select("alias")
        .eq("room_id", msg.room_id)
        .eq("user_id", msg.sender_id)
        .maybeSingle(),
    ]);

  const everyone = (members ?? [])
    .map((m: { user_id: string }) => m.user_id)
    .filter((id: string) => id && id !== msg.sender_id);
  if (everyone.length === 0) return;

  // Skip whoever muted this conversation or this sender (notification_mutes;
  // the in-app sound and pop-up honour the same rows). Calls are unaffected.
  // Focus is read in the same round trip: a person already looking at this
  // room does not need a second Web Push.
  const [{ data: mutes }, focused] = await Promise.all([
    supabase
      .from("notification_mutes")
      .select("user_id")
      .in("user_id", everyone)
      .or(`room_id.eq.${msg.room_id},muted_user_id.eq.${msg.sender_id}`),
    usersFocusedOnRoom(supabase, everyone, msg.room_id),
  ]);
  const muted = new Set(
    (mutes ?? []).map((m: { user_id: string }) => m.user_id),
  );
  const recipients = everyone.filter((id: string) => !muted.has(id));
  if (recipients.length === 0) return;

  const senderProfile = sender as {
    full_name: string;
    public_name: string | null;
    role: string | null;
  } | null;
  const roomAlias =
    (aliasRow as { alias?: string } | null)?.alias ?? null;
  const senderName = senderProfile
    ? publicDisplayName({ ...senderProfile, room_alias: roomAlias })
    : "Someone";
  const roomType = (room as { type?: string } | null)?.type;
  const roomName = (room as { name?: string } | null)?.name;
  const isDm = roomType === "dm";

  // A room where members only see their own messages: the notification
  // carries the sender's name and the first 140 characters, so pushing it to
  // the room would hand everyone exactly what the rule hides. Only the people
  // allowed to read it hear about it. This runs as the service role, so RLS
  // does not do it for us.
  let audience = recipients;
  if ((room as { own_messages_only?: boolean } | null)?.own_messages_only) {
    const { data: reviewers } = await supabase
      .from("profiles")
      .select("id")
      .in("role", ["admin", "owner", "manager"])
      .eq("is_active", true)
      .in("id", recipients);
    audience = (reviewers ?? []).map((a: { id: string }) => a.id);
    if (audience.length === 0) return;
  }

  const toPush = audience.filter((id) => !focused.has(id));
  if (toPush.length === 0) return;

  const preview = msg.kind === "file" ? "📎 Attachment" : (msg.body ?? "");
  const title = isDm ? senderName : roomName || "New message";
  const body = (isDm ? preview : `${senderName}: ${preview}`).slice(0, 140);

  await sendToUsers(
    supabase,
    toPush,
    withIcons({
      title,
      body,
      url: `/rooms/${msg.room_id}`,
      tag: `room-${msg.room_id}`,
      type: "message",
    }),
  );
}

/** Incoming call invite → push the one person being rung. */
async function onCallSignal(
  supabase: SupabaseClient,
  row: SignalRow,
  gate: CallPushGate,
): Promise<void> {
  if (!row || !row.to_user || !row.call_id) return;
  const p = row.payload ?? {};
  // The caller's name comes from their profile, never from the signal: the
  // payload is written by the caller's browser, so trusting p.fromName let
  // anyone who shares a room put any text on a colleague's lock screen.
  const callerName = async () => {
    const { data } = await supabase
      .from("profiles")
      .select("full_name, public_name")
      .eq("id", row.from_user)
      .maybeSingle();
    return data ? publicDisplayName(data as { full_name: string; public_name: string | null }) : "Someone";
  };

  // Accept. The DB kind is `answer` (callee → caller); `accept` is handled
  // the same way. Mark both ends: the invitee is from_user on answer, while
  // a hangup that should be suppressed is addressed to that same user.
  if (row.kind === "answer" || row.kind === "accept") {
    gate.markAnswered(`${row.call_id}:${row.from_user}`);
    gate.markAnswered(`${row.call_id}:${row.to_user}`);
    return;
  }

  // Replace a still-ringing "Incoming call" with a quiet "Missed call" only
  // when this person was rung and never picked up. An answered call, a group
  // leave (payload.group), or a hangup for any other reason must not.
  if (row.kind === "hangup") {
    const key = `${row.call_id}:${row.to_user}`;
    if (!gate.wasNotified(key)) return;
    if (gate.wasAnswered(key)) {
      gate.clearNotified(key);
      return;
    }
    if (p.group) {
      gate.clearNotified(key);
      return;
    }
    if (p.reason && p.reason !== "timeout" && p.reason !== "cancel") {
      gate.clearNotified(key);
      return;
    }
    gate.clearNotified(key);
    const caller = await callerName();
    await sendToUsers(
      supabase,
      [row.to_user],
      withIcons({
        title: "Missed call",
        body: `${caller} called`,
        url: `/rooms/${row.room_id}`,
        tag: "call",
        type: "message",
      }),
    );
    return;
  }

  if (row.kind !== "invite") return;
  if (p.joining) return; // a presence announcement, not a fresh ring
  if (gate.alreadyNotified(`${row.call_id}:${row.to_user}`)) return;

  const caller = await callerName();
  const body = p.group ? `${caller} started a group call` : `${caller} is calling`;

  await sendToUsers(
    supabase,
    [row.to_user],
    withIcons({
      title: "Incoming call",
      body,
      url: `/rooms/${row.room_id}`,
      tag: "call",
      type: "call",
    }),
  );
}

/** Fan a payload out to every registered device of the given users. */
async function sendToUsers(
  supabase: SupabaseClient,
  userIds: string[],
  payload: PushPayload,
): Promise<void> {
  const { data: subs } = await supabase
    .from("push_subscriptions")
    .select("id, endpoint, p256dh, auth")
    .in("user_id", userIds);
  if (!subs || subs.length === 0) return;

  const body = JSON.stringify(payload);
  await Promise.all(
    subs.map(async (s: { id: string; endpoint: string; p256dh: string; auth: string }) => {
      // A network blip ("socket hang up": 46 notifications lost in one
      // second on Oct 3) or a busy push service (429/5xx) gets two more
      // tries for a message; anything else is final.
      for (let attempt = 0; ; attempt++) {
        try {
          // TTL + urgency matter for Apple Web Push; without them iOS can
          // drop or delay delivery even when the endpoint returns 201.
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            body,
            {
              TTL: payload.type === "call" ? 60 : 86400,
              urgency: "high",
              headers: payload.tag ? { Topic: String(payload.tag).slice(0, 32) } : undefined,
            },
          );
          if (attempt > 0) console.warn(`[push] sent on retry ${attempt}`);
          return;
        } catch (err) {
          const code = (err as { statusCode?: number })?.statusCode;
          // 404/410 = the browser dropped this subscription; forget it.
          if (code === 404 || code === 410) {
            await supabase.from("push_subscriptions").delete().eq("id", s.id);
            return;
          }
          // Not a call ring: a retried ring could land after the caller
          // hung up (the "Missed call" push has no delay) and ring for a
          // call that is over.
          const transient =
            payload.type !== "call" &&
            (code === undefined || code === 429 || code >= 500);
          if (!transient || attempt >= 2) {
            console.warn("[push] send failed:", code ?? (err as Error)?.message);
            return;
          }
          await new Promise((r) => setTimeout(r, attempt === 0 ? 200 : 800));
        }
      }
    }),
  );
}
