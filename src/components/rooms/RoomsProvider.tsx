"use client";

/**
 * Live room-list state for the whole shell (sidebar + mobile list).
 * Seeded from the server layout's get_my_rooms snapshot; kept live by
 * the global message-INSERT subscription. Fallback refetches cover
 * what realtime can't: rooms created after the snapshot (fresh DMs,
 * new groups, being added by someone else) and long-lived tabs.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  ensureRealtimeAuth,
  subscribeToAllMessageInserts,
  subscribeToMyMembershipChanges,
  subscribeToMyMuteChanges,
} from "@/lib/supabase/realtime";
import {
  installAutoResume,
  playMentionChime,
  playMessageChime,
} from "@/lib/call/tones";
import { readNotifyPrefs } from "@/lib/notify-prefs";
import {
  areMutesLoaded,
  isRoomMuted,
  isUserMuted,
  loadMutes,
} from "@/lib/mutes";
import { publicDisplayName } from "@/lib/display-name";
import { isCapacitorAndroid, isDesktopShell, notify } from "@/lib/notify";
import { setTabBadge } from "@/lib/tab-badge";
import type { MyRoom } from "@/lib/types";

/** Short-lived sender labels for foreground group toasts. */
const senderNameCache = new Map<string, string>();

function sortRooms(list: MyRoom[]): MyRoom[] {
  return [...list].sort((a, b) => {
    const ap = a.pinned_at ? 1 : 0;
    const bp = b.pinned_at ? 1 : 0;
    if (ap !== bp) return bp - ap;
    const at = a.last_message_at ? Date.parse(a.last_message_at) : 0;
    const bt = b.last_message_at ? Date.parse(b.last_message_at) : 0;
    return bt - at;
  });
}

function lastMessageAt(room: MyRoom): number {
  const t = room.last_message_at ? Date.parse(room.last_message_at) : 0;
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Server snapshots can land after a live insert. Keep the row whose
 * last_message_at is newer so a refresh doesn't roll the sidebar back.
 * Other fields (name, pin, membership) still come from the snapshot.
 */
function mergeRoomLists(prev: MyRoom[], incoming: MyRoom[]): MyRoom[] {
  const prevById = new Map(prev.map((r) => [r.room_id, r]));
  return sortRooms(
    incoming.map((next) => {
      const existing = prevById.get(next.room_id);
      if (!existing || lastMessageAt(existing) <= lastMessageAt(next)) {
        return next;
      }
      return {
        ...next,
        last_message_at: existing.last_message_at,
        last_message_body: existing.last_message_body,
        last_message_kind: existing.last_message_kind,
        last_message_sender: existing.last_message_sender,
        unread_count: existing.unread_count,
      };
    }),
  );
}

type RoomsContextValue = {
  rooms: MyRoom[];
  refetch: () => Promise<void>;
  setPinned: (roomId: string, pinned: boolean) => Promise<void>;
};

const RoomsContext = createContext<RoomsContextValue | null>(null);

export function useRooms() {
  const ctx = useContext(RoomsContext);
  if (!ctx) throw new Error("useRooms must be used inside RoomsProvider");
  return ctx;
}

/**
 * How long a delivery receipt waits for more messages before it is sent.
 * Deliberately long: every receipt is a row write that Realtime replays to
 * every open tab of that chat, so in a big group a chatty minute used to
 * cost thousands of deliveries. Waiting a couple of seconds collapses a
 * burst into one write, at the cost of the sender's second tick landing a
 * moment later.
 */
const DELIVERED_DEBOUNCE_MS = 2_500;

function activeRoomId(pathname: string): string | null {
  const m = pathname.match(/^\/rooms\/([0-9a-f-]{36})/);
  return m ? m[1] : null;
}

/**
 * How often to refresh user_focus while the room stays open. The push
 * sender treats a row older than two minutes as a closed tab, so this
 * stays well inside that window and still allows a missed write.
 */
const FOCUS_REFRESH_MS = 45_000;

/** Ordered so a blur's clear cannot be overwritten by an older refresh. */
let focusWriteQueue: Promise<void> = Promise.resolve();
let focusRpcMissing = false;
let focusGeneration = 0;
/** Set by the effect that is currently publishing a room, cleared on its cleanup. */
let focusHeld = false;

function enqueueUserFocus(
  supabase: ReturnType<typeof createClient>,
  roomId: string | null,
) {
  if (focusRpcMissing) return;
  const generation = ++focusGeneration;
  focusWriteQueue = focusWriteQueue
    .then(async () => {
      // A newer intent was queued (room change, blur). Don't apply this one.
      if (focusRpcMissing || generation !== focusGeneration) return;
      const { error } = await supabase.rpc("set_user_focus", {
        p_room: roomId,
      });
      if (!error) return;
      const code = (error as { code?: string }).code ?? "";
      const missing =
        code === "PGRST202" ||
        code === "42883" ||
        code === "42P01" ||
        code === "PGRST205" ||
        /set_user_focus|user_focus|schema cache/i.test(error.message ?? "");
      // Migration not applied yet: keep the chat working and stop retrying.
      if (missing) {
        focusRpcMissing = true;
        return;
      }
      console.warn("set_user_focus", error.message);
    })
    .catch((err: unknown) => {
      console.warn(
        "set_user_focus",
        err instanceof Error ? err.message : err,
      );
    });
}

export function RoomsProvider({
  initialRooms,
  currentUserId,
  children,
}: {
  initialRooms: MyRoom[];
  currentUserId: string;
  children: React.ReactNode;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [rooms, setRooms] = useState(initialRooms);
  // A ref mirror so the message-insert handler can look up a room's name
  // for the notification without re-subscribing on every rooms change.
  const roomsRef = useRef(rooms);
  roomsRef.current = rooms;
  const prev_find = (id: string) => roomsRef.current.find((r) => r.room_id === id);
  const pathname = usePathname();
  const activeRef = useRef<string | null>(activeRoomId(pathname));
  activeRef.current = activeRoomId(pathname);

  useEffect(() => {
    setRooms((prev) => mergeRoomLists(prev, initialRooms));
  }, [initialRooms]);

  const refetch = useCallback(async () => {
    const { data, error } = await supabase.rpc("get_my_rooms");
    if (error || !data) return;
    // The room being read is read by definition: mark_room_read may not
    // have landed yet, and showing a badge on the open room is wrong.
    setRooms(
      sortRooms(
        (data as MyRoom[]).map((r) =>
          r.room_id === activeRef.current ? { ...r, unread_count: 0 } : r,
        ),
      ),
    );
  }, [supabase]);

  // Delivery receipts: tell the server a message reached this device, so
  // the sender's tick turns double. One trailing call per room per burst;
  // deliveredUpTo remembers how far each room has been acknowledged, so the
  // catch-up below never repeats a call that already landed.
  const deliveredUpTo = useRef(new Map<string, number>());
  const deliveredTimers = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  const markDelivered = useCallback(
    (roomId: string, messageAt: string) => {
      const t = Date.parse(messageAt);
      if ((deliveredUpTo.current.get(roomId) ?? 0) >= t) return;
      deliveredUpTo.current.set(roomId, t);
      const timers = deliveredTimers.current;
      const pending = timers.get(roomId);
      if (pending) clearTimeout(pending);
      timers.set(
        roomId,
        setTimeout(() => {
          timers.delete(roomId);
          // Acknowledge up to the newest message seen while the timer ran,
          // not the one that started it. Naming the moment lets the server
          // skip the write when this room is already acknowledged that far.
          const upTo = deliveredUpTo.current.get(roomId);
          void supabase
            .rpc("mark_room_delivered", {
              p_room_id: roomId,
              p_at: upTo ? new Date(upTo).toISOString() : null,
            })
            .then(({ error }) => {
              // Forget it so the next message or focus retries.
              if (error) deliveredUpTo.current.delete(roomId);
            });
        }, DELIVERED_DEBOUNCE_MS),
      );
    },
    [supabase],
  );

  useEffect(() => {
    const timers = deliveredTimers.current;
    return () => timers.forEach(clearTimeout);
  }, []);

  // Catch-up: anything that arrived while this device was offline or the
  // app was closed shows up as unread in the room list.
  useEffect(() => {
    for (const r of rooms) {
      if (r.unread_count > 0 && r.last_message_at) {
        markDelivered(r.room_id, r.last_message_at);
      }
    }
  }, [rooms, markDelivered]);

  // Live updates from message inserts (RLS-filtered per subscriber).
  useEffect(() => {
    let channel: ReturnType<typeof subscribeToAllMessageInserts> | null = null;
    let cancelled = false;

    // The chime needs an unlocked AudioContext; CallProvider installs the
    // same gesture hook, but this provider must not depend on that.
    installAutoResume();

    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = subscribeToAllMessageInserts(supabase, (msg) => {
        const mine = msg.sender_id === currentUserId;
        // Own inserts still refresh this room's preview and sort. They do
        // not badge it and they do not chime — delivery and sound are for
        // everyone else's messages. Typing stays on the room channel.
        if (!mine) {
          // The chat that is open and on screen marks itself read (ChatRoom),
          // and a read now counts as a delivery too — so a delivery receipt
          // here would be a second write saying nothing new.
          const readingItNow =
            msg.room_id === activeRef.current &&
            document.visibilityState === "visible";
          // Only rooms this user belongs to: an admin's subscription also sees
          // rooms they merely oversee, where there is no receipt to give.
          if (
            !readingItNow &&
            msg.sender_id &&
            roomsRef.current.some((r) => r.room_id === msg.room_id)
          ) {
            markDelivered(msg.room_id, msg.created_at);
          }
          // Someone else's message that you are not currently reading:
          // another room, or this room while the tab is hidden/unfocused.
          // System notices ("X joined") stay silent.
          // Admins/owners can realtime-see rooms they are not in — never
          // chime or toast those (membership list is the gate).
          const inMyRooms = roomsRef.current.some(
            (r) => r.room_id === msg.room_id,
          );
          const notLooking =
            msg.room_id !== activeRef.current ||
            document.visibilityState !== "visible" ||
            !document.hasFocus();
          // A muted conversation, or a muted person anywhere, stays silent.
          // Until the mute snapshot has loaded, stay silent too — an empty
          // cache would chime rooms this person has muted.
          const muted =
            !areMutesLoaded() ||
            isRoomMuted(msg.room_id) ||
            Boolean(msg.sender_id && isUserMuted(msg.sender_id));
          if (
            inMyRooms &&
            msg.kind !== "system" &&
            notLooking &&
            !muted
          ) {
            const prefs = readNotifyPrefs();
            const mentions = (msg.metadata as { mentions?: string[] } | null)
              ?.mentions;
            const mentioned =
              Array.isArray(mentions) && mentions.includes(currentUserId);
            // @mentions keep their own switch so muting the room's general
            // sound doesn't silence someone calling you out by name. A room
            // the user muted (isRoomMuted) stays fully silent — no chime and
            // no pop-up — regardless of the global switches.
            if (mentioned ? prefs.mentions : prefs.messages) {
              if (mentioned) playMentionChime();
              else playMessageChime();
              const room = prev_find(msg.room_id);
              const preview =
                msg.kind === "file"
                  ? "Sent an attachment"
                  : msg.body.slice(0, 140);
              // OS toast while the app is open (other room / unfocused). On iOS,
              // lock-screen alerts come from Web Push; in-use alerts must also
              // go through the service worker (see notify()). Capacitor Android
              // and the Windows shell have no Web Push — local notifications
              // must fire even when the window is hidden, as long as the
              // process is still running.
              if (
                document.visibilityState === "visible" ||
                isCapacitorAndroid() ||
                isDesktopShell()
              ) {
                void (async () => {
                  const isDm = room?.type === "dm";
                  let body = preview;
                  if (!isDm && msg.sender_id) {
                    const cacheKey = `${msg.room_id}:${msg.sender_id}`;
                    let sender = senderNameCache.get(cacheKey);
                    if (!sender) {
                      const [{ data }, { data: aliasRow }] = await Promise.all([
                        supabase
                          .from("profiles")
                          .select("full_name, public_name, role")
                          .eq("id", msg.sender_id)
                          .maybeSingle(),
                        supabase
                          .from("room_member_aliases")
                          .select("alias")
                          .eq("room_id", msg.room_id)
                          .eq("user_id", msg.sender_id)
                          .maybeSingle(),
                      ]);
                      sender = data
                        ? publicDisplayName({
                            ...(data as {
                              full_name: string;
                              public_name: string | null;
                              role: string | null;
                            }),
                            room_alias:
                              (aliasRow as { alias?: string } | null)?.alias ??
                              null,
                          })
                        : "Someone";
                      senderNameCache.set(cacheKey, sender);
                    }
                    body = `${sender}: ${preview}`.slice(0, 140);
                  }
                  notify({
                    title: room?.display_name || "New message",
                    body,
                    tag: `room-${msg.room_id}`,
                    url: `/rooms/${msg.room_id}`,
                  });
                })();
              }
            }
          }
        }
        setRooms((prev) => {
          const idx = prev.findIndex((r) => r.room_id === msg.room_id);
          if (idx < 0) {
            // Room not in the snapshot (e.g. brand-new DM to me) —
            // pull the authoritative list.
            void refetch();
            return prev;
          }
          const next = [...prev];
          const room = { ...next[idx] };
          // The open room is already being read — don't inflate its badge.
          // A message you sent is not unread for you.
          if (!mine && room.room_id !== activeRef.current) {
            room.unread_count += 1;
          }
          // Today-left badge comes from the server; don't invent a total.
          if (
            (msg.metadata as { event?: string } | null)?.event === "appointment"
          ) {
            void refetch();
          }
          room.last_message_at = msg.created_at;
          room.last_message_body = msg.body.slice(0, 140);
          room.last_message_kind = msg.kind;
          // We don't know the new sender's name here; keeping the old one
          // would label this message with the previous speaker.
          room.last_message_sender = null;
          next.splice(idx, 1);
          next.unshift(room);
          return sortRooms(next);
        });
      });
    })();

    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, currentUserId, refetch, markDelivered]);

  // Being added to or removed from a room produces no message the current
  // list would notice, and room_members is not something the message
  // subscription sees. Watch this user's own membership rows and pull the
  // authoritative list when one appears or disappears.
  //
  // This user's own delivered stamps land here too, once per incoming
  // burst. Only a read (on this or another device) changes the badges, so an
  // UPDATE that leaves last_read_at where it was needs no refetch.
  const lastReadSeen = useRef(new Map<string, string>());
  useEffect(() => {
    let channel: ReturnType<typeof subscribeToMyMembershipChanges> | null = null;
    let cancelled = false;
    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = subscribeToMyMembershipChanges(
        supabase,
        currentUserId,
        ({ eventType, row }) => {
          if (eventType === "UPDATE" && row.room_id) {
            const readAt = row.last_read_at ?? "";
            if (lastReadSeen.current.get(row.room_id) === readAt) return;
            lastReadSeen.current.set(row.room_id, readAt);
          }
          void refetch();
        },
      );
    })();
    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, currentUserId, refetch]);

  // Opening a room zeroes its badge locally (ChatRoom calls
  // mark_room_read server-side); unknown room ids trigger a refetch.
  useEffect(() => {
    const id = activeRoomId(pathname);
    if (!id) return;
    setRooms((prev) => {
      const idx = prev.findIndex((r) => r.room_id === id);
      if (idx < 0) {
        void refetch();
        return prev;
      }
      if (prev[idx].unread_count === 0) return prev;
      const next = [...prev];
      next[idx] = { ...next[idx], unread_count: 0 };
      return next;
    });
  }, [pathname, refetch]);

  // Tell the push sender which room this tab is actually reading. A fresh
  // row suppresses the Web Push for that room; blur, hide, or leaving the
  // shell clears it. A tab that is not looking does not write, so a
  // background tab cannot clear the room the focused tab has open.
  // The service worker still shows notifications that are sent.
  useEffect(() => {
    let wasLooking = false;

    const roomIfLooking = (): string | null => {
      const roomId = activeRef.current;
      if (
        roomId &&
        document.visibilityState === "visible" &&
        document.hasFocus()
      ) {
        return roomId;
      }
      return null;
    };

    const publish = () => {
      const roomId = roomIfLooking();
      if (roomId) {
        wasLooking = true;
        focusHeld = true;
        enqueueUserFocus(supabase, roomId);
        return;
      }
      if (!wasLooking) return;
      wasLooking = false;
      focusHeld = false;
      enqueueUserFocus(supabase, null);
    };

    publish();
    const timer = setInterval(() => {
      const roomId = roomIfLooking();
      if (!roomId) return;
      wasLooking = true;
      focusHeld = true;
      enqueueUserFocus(supabase, roomId);
    }, FOCUS_REFRESH_MS);

    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      publish();
    };

    window.addEventListener("focus", publish);
    window.addEventListener("blur", publish);
    document.addEventListener("visibilitychange", publish);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", publish);

    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", publish);
      window.removeEventListener("blur", publish);
      document.removeEventListener("visibilitychange", publish);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", publish);
      const holding = wasLooking;
      wasLooking = false;
      if (holding) focusHeld = false;
      // Pathname changes remount this effect before the microtask. If the
      // next one is still looking it sets focusHeld again and this clear
      // is skipped; leaving the room or the shell is what writes null.
      queueMicrotask(() => {
        if (holding && !focusHeld) enqueueUserFocus(supabase, null);
      });
    };
  }, [supabase, pathname]);

  // Mutes are per person and shared across devices. Load them before
  // treating the snapshot as ready, then follow this user's rows so a
  // mute on another device lands here. This channel is not the room
  // channel, so typing broadcasts are left alone.
  useEffect(() => {
    let channel: ReturnType<typeof subscribeToMyMuteChanges> | null = null;
    let cancelled = false;
    (async () => {
      await loadMutes();
      if (cancelled) return;
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = subscribeToMyMuteChanges(supabase, currentUserId, () => {
        void loadMutes();
      });
    })();
    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, currentUserId]);

  // Long-lived tabs self-heal on focus (mirrors ChatRoom's pattern), which
  // also picks up mutes changed on another device.
  useEffect(() => {
    const onFocus = () => {
      void refetch();
      void loadMutes();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refetch]);

  // Appointment badge is server-computed; refresh on an interval so a tab
  // left open still tracks Eastern midnight day + status changes.
  useEffect(() => {
    const id = window.setInterval(() => {
      void refetch();
    }, 60_000);
    return () => window.clearInterval(id);
  }, [refetch]);

  // #9 Browser-tab unread indicator: title prefix + favicon dot. Cleared
  // automatically as the unread count returns to zero (rooms marked read).
  useEffect(() => {
    setTabBadge(rooms.reduce((n, r) => n + r.unread_count, 0));
  }, [rooms]);

  const setPinned = useCallback(
    async (roomId: string, pinned: boolean) => {
      const { error } = await supabase.rpc("set_room_pinned", {
        p_room: roomId,
        p_pinned: pinned,
      });
      if (error) {
        console.warn("set_room_pinned", error.message);
        return;
      }
      setRooms((prev) =>
        sortRooms(
          prev.map((r) =>
            r.room_id === roomId
              ? { ...r, pinned_at: pinned ? new Date().toISOString() : null }
              : r,
          ),
        ),
      );
    },
    [supabase],
  );

  const value = useMemo(
    () => ({ rooms, refetch, setPinned }),
    [rooms, refetch, setPinned],
  );

  return <RoomsContext.Provider value={value}>{children}</RoomsContext.Provider>;
}
