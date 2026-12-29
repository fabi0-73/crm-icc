"use client";

import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import type { RealtimeChannel } from "@supabase/supabase-js";
import {
  Bold,
  CalendarDays,
  CalendarPlus,
  ChevronDown,
  ChevronLeft,
  CircleUserRound,
  ClipboardList,
  FileText,
  Hash,
  Info,
  Italic,
  List,
  ListOrdered,
  Paperclip,
  Pin,
  Search,
  SendHorizontal,
  Trash2,
  Underline,
  X,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import {
  ensureRealtimeAuth,
  fetchMessagesBefore,
  fetchMessagesSince,
  fetchPinnedMessages,
  fetchRoomMembers,
  sendTyping,
  subscribeToRoomMembers,
  subscribeToRoomMessages,
  type TypingEvent,
} from "@/lib/supabase/realtime";
import {
  deleteMessage,
  deleteRoom,
  editMessage,
  markRoomRead,
  setMessagePinned,
} from "@/app/actions/rooms";
import { CallButton } from "@/components/call/CallButton";
import { ScreenShareRosterButton } from "@/components/call/ScreenShareRosterButton";
import { canManageScreenShareRoster, SCREEN_SHARE_ROOM_ID } from "@/lib/screen-share-roster";
import { JoinCallButton } from "@/components/call/JoinCallButton";
import { useCall } from "@/components/call/CallProvider";
import { useRooms } from "@/components/rooms/RoomsProvider";
import { VoiceRecorder } from "@/components/chat/VoiceRecorder";
import {
  VoiceMessageBubble,
  isVoiceMessage,
} from "@/components/chat/VoiceMessageBubble";
import { Avatar } from "@/components/Avatar";
import { MentionPopup } from "@/components/MentionPopup";
import { MessageActions } from "@/components/MessageActions";
import { MessageStatus } from "@/components/MessageStatus";
import { deliveryStatus, seenByMembers } from "@/lib/receipts";
import { SeenByAvatars } from "@/components/SeenByAvatars";
import { matchesName, publicDisplayName } from "@/lib/display-name";
import { hasAdminPowers } from "@/lib/roles";
import { MuteToggle, PersonMuteButton } from "@/components/MuteToggle";
import {
  StagedAttachments,
  type StagedItem,
} from "@/components/StagedAttachments";
import { PresenceDot } from "@/components/PresenceDot";
import { AssistantStatusBadge } from "@/components/AssistantStatusControl";
import { useIsOnline } from "@/components/presence/PresenceProvider";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/uikit/sheet";
import { GroupDetails } from "@/components/GroupDetails";
import { MediaHistory } from "@/components/MediaHistory";
import { PostCounts } from "@/components/PostCounts";
import { AppointmentForm } from "@/components/AppointmentForm";
import { AgentGroupClockBar } from "@/components/AgentGroupClockBar";
import { RoomSearch } from "@/components/RoomSearch";
import { ReportForm } from "@/components/ReportForm";
import { ReportTotals } from "@/components/ReportTotals";
import { MessageReactions } from "@/components/MessageReactions";
import { EmojiPicker } from "@/components/EmojiPicker";
import { SeenByDialog } from "@/components/SeenByDialog";
import { ImageLightbox } from "@/components/ImageLightbox";
import {
  messageAttachments,
  type MessageAttachment,
} from "@/lib/media/attachments";
import { renderRichText } from "@/lib/chat/rich-text";
import { buildDaySections, HYDRATION_TIME_ZONE } from "@/lib/chat/grouping";
import type {
  Message,
  Role,
  RoomMemberRole,
  RoomMemberView,
  RoomType,
} from "@/lib/types";

/** Which panel the details sheet is showing. */
type DetailsTab = "members" | "media" | "counts";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Messages are chat, not documents — anything longer belongs in a file. */
const MAX_MESSAGE_CHARS = 1000;
/** Show the counter only when the limit is actually in sight. */
const COUNTER_VISIBLE_FROM = 800;

/**
 * Attachments are restricted to formats a team actually shares. This is an
 * ALLOWLIST rather than a blocklist of ".exe"-style extensions: a blocklist
 * is impossible to keep complete (.exe .msi .bat .cmd .scr .js .jar .ps1 …),
 * and anything unexpected should be refused rather than waved through.
 */
// No .svg: an SVG can carry script, and files are served from the CRM's
// own address, so opening one would run it as the viewer.
const ALLOWED_FILE_EXT = new Set([
  // documents
  "pdf", "doc", "docx", "xls", "xlsx", "csv", "ppt", "pptx",
  "txt", "rtf", "odt", "ods", "odp",
  // images
  "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "bmp", "avif",
  // audio / video
  "mp3", "wav", "m4a", "ogg", "mp4", "mov", "webm", "avi", "mkv",
  // archives
  "zip", "rar", "7z",
]);

function fileExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1).toLowerCase() : "";
}

/** null when allowed, otherwise the reason to show the user. */
function rejectFile(file: File): string | null {
  if (file.size > MAX_FILE_BYTES) {
    return `${file.name} is larger than 25 MB.`;
  }
  const ext = fileExt(file.name);
  if (!ext) return `${file.name} has no file extension, so it can't be sent.`;
  if (!ALLOWED_FILE_EXT.has(ext)) {
    return `.${ext} files can't be sent for security reasons. Allowed: documents, images, audio, video and zip archives.`;
  }
  return null;
}
const TYPING_THROTTLE_MS = 2000;
const TYPING_EXPIRE_MS = 4000;
const PAGE_SIZE = 50;

/**
 * Supabase Storage keys accept only an S3-safe ASCII subset, so a file
 * named "Relazione città.pdf" fails to upload. The real name is kept in
 * attachment_name; the key only has to be unique and legal.
 */
function safeKeyName(name: string) {
  const cleaned = name
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-80);
  return cleaned.length > 0 ? cleaned : "file";
}

function formatMsgTime(iso: string) {
  return new Date(iso).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Tirane",
  });
}

function formatBytes(n: number | null) {
  if (!n || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

type SignFn = (path: string) => Promise<string | null>;

export function ChatRoom({
  roomId,
  roomName,
  roomType = "group",
  agentId = null,
  roomAvatarUrl = null,
  roomBackgroundUrl = null,
  roomCreatedBy = null,
  dmOtherUserId = null,
  currentUserId,
  currentUserRole = "assistant",
  myRoomRole = "member",
  members: initialMembers,
  initialMessages,
  hasOlder = false,
  leading = "back",
  readOnly = false,
  dmBlocked = false,
  ownMessagesOnly = false,
  appointmentForm = false,
  reportForm = false,
}: {
  roomId: string;
  roomName: string;
  roomType?: RoomType;
  /** Set for agent workspaces so an admin can clear that agent's history. */
  agentId?: string | null;
  roomAvatarUrl?: string | null;
  /** Group wallpaper behind the message stream; null for DMs. */
  roomBackgroundUrl?: string | null;
  /** Who created the room — used to gate group deletion (creator or admin). */
  roomCreatedBy?: string | null;
  dmOtherUserId?: string | null;
  currentUserId: string;
  currentUserRole?: Role;
  myRoomRole?: RoomMemberRole;
  members: RoomMemberView[];
  initialMessages: Message[];
  /** More history exists above the first loaded message. */
  hasOlder?: boolean;
  /** Agents have no sidebar or tab bar — their only way out is here. */
  leading?: "back" | "account";
  /**
   * A non-member admin previewing history: read the conversation but no
   * composer, no reply/edit affordances, no marking the room read.
   */
  readOnly?: boolean;
  /** A DM between an agent and an assistant: no posting or calling (0034). */
  dmBlocked?: boolean;
  /**
   * A drop box (rooms.own_messages_only): everyone posts, but a member reads
   * only what they sent — admins read all of it. The database enforces this;
   * here it only removes what would be misleading or pointlessly revealing.
   */
  ownMessagesOnly?: boolean;
  /** rooms.appointment_form: the composer offers "New appointment", whose
   *  entries feed the Excel export (migration 0023). */
  appointmentForm?: boolean;
  /** rooms.report_form: the same, with "New report" (migration 0027). */
  reportForm?: boolean;
}) {
  const supabase = useMemo(() => createClient(), []);
  const { phase: callPhase } = useCall();
  const { rooms } = useRooms();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [messages, setMessages] = useState<Message[]>(initialMessages);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const [members, setMembers] = useState<RoomMemberView[]>(initialMembers);
  const membersRef = useRef(members);
  membersRef.current = members;
  const [myRole, setMyRole] = useState<RoomMemberRole>(myRoomRole);
  const [body, setBody] = useState("");
  const [sending, setSending] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showMembers, setShowMembers] = useState(false);
  const [confirmDeleteDm, setConfirmDeleteDm] = useState(false);
  const [deletingDm, setDeletingDm] = useState(false);
  /** Which pane of the details sheet is showing (roster vs shared media). */
  const [detailsTab, setDetailsTab] = useState<DetailsTab>("members");
  const [typers, setTypers] = useState<Record<string, number>>({});
  const [older, setOlder] = useState({ has: hasOlder, loading: false });
  /** Group wallpaper, kept live so every member sees a change at once. */
  const [backgroundUrl, setBackgroundUrl] = useState<string | null>(
    roomBackgroundUrl,
  );

  // #8 attachment staging — one OR MORE picked-but-unsent files, each with
  // its own preview object URL. A mirror ref lets unmount revoke them all.
  const [staged, setStaged] = useState<StagedItem[]>([]);
  const stagedRef = useRef<StagedItem[]>([]);
  // #6 mentions — the active "@…" token (if any) and the ids we've inserted.
  const [mention, setMention] = useState<{ query: string; start: number } | null>(
    null,
  );
  const [mentionIndex, setMentionIndex] = useState(0);
  const recordedMentionsRef = useRef<Map<string, string>>(new Map());
  // #7 reply/edit — the message being replied to and the id being edited.
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  // #8 jump-to-latest visibility, derived from scroll position.
  const [showJump, setShowJump] = useState(false);
  /** Messages that arrived while the reader was scrolled away from the
   *  bottom, so the jump button can say how many they haven't seen. */
  const [unseenBelow, setUnseenBelow] = useState(0);
  // Pins outside the loaded window (see pinnedMessages) and whether the
  // banner is showing all of them.
  const [remotePins, setRemotePins] = useState<Message[]>([]);
  const [showAllPins, setShowAllPins] = useState(false);

  const streamRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  // The composer floats over the stream (glass needs something behind it),
  // so the stream reserves its height as bottom padding and scroll padding —
  // otherwise the newest message would sit underneath it.
  const composerRef = useRef<HTMLDivElement>(null);
  const composerRoRef = useRef<ResizeObserver | null>(null);
  const [composerH, setComposerH] = useState(0);
  // Callback ref: the footer swaps between clock-pending / locked / composer
  // nodes. A one-shot effect on [readOnly] left the observer on a detached
  // node, so padding stayed too small and the last message hid under the bar.
  const bindComposer = useCallback((node: HTMLDivElement | null) => {
    composerRef.current = node;
    if (composerRoRef.current) {
      composerRoRef.current.disconnect();
      composerRoRef.current = null;
    }
    if (!node) {
      setComposerH(0);
      return;
    }
    const measure = () => setComposerH(node.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    composerRoRef.current = ro;
  }, []);
  useEffect(() => {
    return () => {
      composerRoRef.current?.disconnect();
      composerRoRef.current = null;
    };
  }, []);
  const fileRef = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  /** Caret saved when the emoji picker opens (search autofocus steals focus). */
  const emojiCaretRef = useRef<{ start: number; end: number } | null>(null);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const nearBottomRef = useRef(true);
  const didInitScrollRef = useRef(false);
  const lastTypingSentRef = useRef(0);
  const markReadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCreatedAtRef = useRef<string | null>(
    initialMessages[initialMessages.length - 1]?.created_at ?? null,
  );
  // Pin snapshot vs a newer local pin/unpin/edit, so a fetch that started
  // earlier cannot paint over a row the live stream already replaced.
  const remotePinsAtRef = useRef(0);
  const localPinAtRef = useRef<Map<string, number>>(new Map());
  // #10 guard so an unknown-sender roster refresh fires once (debounced),
  // never in a loop even if the sender genuinely isn't in the room.
  const senderRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const requestedSenderRefreshRef = useRef<Set<string>>(new Set());

  // Keep a mirror of staged files so the unmount cleanup can revoke every
  // preview URL without re-subscribing on each change.
  useEffect(() => {
    stagedRef.current = staged;
  }, [staged]);

  useEffect(() => {
    setMembers(initialMembers);
  }, [initialMembers]);
  useEffect(() => {
    setMyRole(myRoomRole);
  }, [myRoomRole]);

  // Live roster: any room_members change for this room re-reads the
  // authoritative membership. If it no longer includes me (removed or I
  // left elsewhere), leave the room — staying would 404 on reload.
  const refreshMembers = useCallback(async () => {
    try {
      const roster = await fetchRoomMembers(supabase, roomId);
      setMembers(roster);
      const me = roster.find((m) => m.id === currentUserId);
      if (!me) {
        // A read-only admin is intentionally not a member — don't evict them.
        if (roomType !== "dm" && !readOnly) router.push("/rooms");
        return;
      }
      setMyRole(me.room_role);
    } catch {
      // transient; the next event or a reload reconciles
    }
  }, [supabase, roomId, currentUserId, roomType, router, readOnly]);

  // DMs subscribe too: their membership never changes, but each side's
  // read and delivered stamps do, and those drive the ticks.
  useEffect(() => {
    let channel: ReturnType<typeof subscribeToRoomMembers> | null = null;
    let cancelled = false;
    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = subscribeToRoomMembers(supabase, roomId, ({ eventType, row }) => {
        // Reads, deliveries and role changes arrive as UPDATEs carrying the
        // whole row: patch that member in place. Every message in the room
        // produces one per recipient, so re-reading the roster each time
        // would be a query storm in a busy group.
        if (eventType === "UPDATE" && row.user_id) {
          // History was cut while this room is open: drop anything now
          // outside the window so it doesn't stay on screen until reload.
          if (row.user_id === currentUserId && row.can_view_history_from) {
            const cutoff = row.can_view_history_from;
            const cutoffMs = new Date(cutoff).getTime();
            if (Number.isFinite(cutoffMs)) {
              setMessages((prev) => {
                const next = prev.filter(
                  (m) => new Date(m.created_at).getTime() >= cutoffMs,
                );
                return next.length === prev.length ? prev : next;
              });
              setRemotePins((prev) => {
                const next = prev.filter(
                  (m) => new Date(m.created_at).getTime() >= cutoffMs,
                );
                return next.length === prev.length ? prev : next;
              });
              if (
                !lastCreatedAtRef.current ||
                new Date(lastCreatedAtRef.current).getTime() < cutoffMs
              ) {
                lastCreatedAtRef.current = cutoff;
              }
            }
          }
          const known = membersRef.current.some((m) => m.id === row.user_id);
          if (known) {
            setMembers((prev) =>
              prev.map((m) =>
                m.id === row.user_id
                  ? {
                      ...m,
                      room_role: row.role ?? m.room_role,
                      last_read_at: row.last_read_at ?? m.last_read_at,
                      last_delivered_at:
                        row.last_delivered_at ?? m.last_delivered_at,
                    }
                  : m,
              ),
            );
            if (row.user_id === currentUserId && row.role) setMyRole(row.role);
            return;
          }
        }
        void refreshMembers();
      });
    })();
    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, roomId, currentUserId, refreshMembers]);

  useEffect(() => setBackgroundUrl(roomBackgroundUrl), [roomBackgroundUrl]);

  // The wallpaper is a room-wide setting, so watch the row itself: an
  // admin changing it lands for every member without a refresh.
  useEffect(() => {
    if (roomType !== "group" && roomType !== "agent_workspace") return;
    let channel: RealtimeChannel | null = null;
    let cancelled = false;
    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase
        .channel(`room_background:${roomId}`)
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "rooms",
            filter: `id=eq.${roomId}`,
          },
          (payload) => {
            const row = payload.new as { background_url?: string | null };
            setBackgroundUrl(row.background_url ?? null);
          },
        )
        .subscribe();
    })();
    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [supabase, roomId, roomType]);

  const [apptOpen, setApptOpen] = useState(false);
  /** In-group search over this room's full message/appointment history. */
  const [roomSearchOpen, setRoomSearchOpen] = useState(false);
  /** A form post being corrected through its form (0027). */
  const [formEdit, setFormEdit] = useState<{ kind: FormEvent; id: string } | null>(null);
  const [seenFor, setSeenFor] = useState<Message | null>(null);
  /** Admins/managers posting an appointment for a member (0031). */
  const apptDialers = useMemo(
    () =>
      members
        .filter((m) => m.is_active !== false && m.role !== "agent")
        .map((m) => ({ id: m.id, name: publicDisplayName(m) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [members],
  );
  /** Posts only through a form: no free text, files, voice or replies. */
  const formRoom = appointmentForm || reportForm;
  const memberMap = useMemo(() => {
    const m = new Map<string, string>();
    members.forEach((p) => m.set(p.id, publicDisplayName(p)));
    return m;
  }, [members]);
  // Every name a member can be @mentioned by: mentions typed before someone
  // set a public name use their account name, and should still highlight.
  const mentionMap = useMemo(() => {
    const m = new Map<string, string[]>();
    members.forEach((p) =>
      m.set(p.id, Array.from(new Set([publicDisplayName(p), p.full_name]))),
    );
    return m;
  }, [members]);

  // #10 A message can arrive from someone who joined after this roster was
  // loaded — their name would read as a placeholder until reload. When we
  // meet an unknown, non-null sender, pull the roster once (debounced, and
  // guarded per id so a sender who truly isn't a member can't loop).
  const ensureSenderKnown = useCallback(
    (senderId: string | null) => {
      if (!senderId || memberMap.has(senderId)) return;
      if (requestedSenderRefreshRef.current.has(senderId)) return;
      requestedSenderRefreshRef.current.add(senderId);
      if (senderRefreshTimerRef.current) {
        clearTimeout(senderRefreshTimerRef.current);
      }
      senderRefreshTimerRef.current = setTimeout(() => {
        void refreshMembers();
      }, 400);
    },
    [memberMap, refreshMembers],
  );

  useEffect(() => {
    for (const msg of messages) {
      if (msg.sender_id && !memberMap.has(msg.sender_id)) {
        ensureSenderKnown(msg.sender_id);
      }
    }
  }, [messages, memberMap, ensureSenderKnown]);

  useEffect(
    () => () => {
      if (senderRefreshTimerRef.current) {
        clearTimeout(senderRefreshTimerRef.current);
      }
    },
    [],
  );

  // Days are first grouped in the server's zone so the first paint matches
  // what the server sent, then in this computer's own zone (see grouping).
  // Keep day headers in the same zone as message times, including after load.
  const dayZone = HYDRATION_TIME_ZONE;
  const visibleMessages = useMemo(() => {
    if (roomType !== "agent_workspace") {
      return messages.filter((m) => !(m.kind === "system" && m.deleted_at));
    }
    const hide = new Set([
      "member_added",
      "member_removed",
      "swap",
      "room_renamed",
    ]);
    return messages.filter((m) => {
      if (m.kind !== "system") return true;
      if (m.deleted_at) return false;
      const event = (m.metadata as { event?: unknown } | null)?.event;
      return typeof event !== "string" || !hide.has(event);
    });
  }, [messages, roomType]);

  const sections = useMemo(
    () => buildDaySections(visibleMessages, new Date(), dayZone),
    [visibleMessages, dayZone],
  );
  // A call starting or ending here is the moment to re-check for Join.
  const lastCallEventId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const event = (messages[i].metadata as { event?: unknown } | null)?.event;
      if (event === "call_started" || event === "call_ended") return messages[i].id;
    }
    return null;
  }, [messages]);
  const msgById = useMemo(() => {
    const m = new Map<string, Message>();
    messages.forEach((msg) => m.set(msg.id, msg));
    return m;
  }, [messages]);
  const dmOtherOnline = useIsOnline(dmOtherUserId);

  const mergeMessage = useCallback((msg: Message) => {
    setMessages((prev) => {
      if (prev.some((m) => m.id === msg.id)) return prev;
      const next = [...prev, msg].sort(
        (a, b) =>
          new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
      );
      lastCreatedAtRef.current = next[next.length - 1]?.created_at ?? null;
      return next;
    });
    // Arrived while scrolled up? Surface it on the jump button instead of
    // letting it slip in unnoticed above the fold.
    if (!nearBottomRef.current && msg.sender_id !== currentUserId) {
      setUnseenBelow((n) => n + 1);
    }
    // A message from someone means they stopped typing.
    if (msg.sender_id) {
      setTypers((prev) => {
        if (!(msg.sender_id! in prev)) return prev;
        const next = { ...prev };
        delete next[msg.sender_id!];
        return next;
      });
    }
  }, []);

  // Edits and soft-deletes arrive as UPDATEs: replace the row in place by
  // id. If the id isn't loaded yet (rare — an edit racing the insert), fall
  // back to appending so nothing is lost.
  const upsertMessage = useCallback((msg: Message) => {
    localPinAtRef.current.set(msg.id, Date.now());
    setMessages((prev) => {
      const idx = prev.findIndex((m) => m.id === msg.id);
      if (idx === -1) {
        const next = [...prev, msg].sort(
          (a, b) =>
            new Date(a.created_at).getTime() - new Date(b.created_at).getTime(),
        );
        lastCreatedAtRef.current = next[next.length - 1]?.created_at ?? null;
        return next;
      }
      const next = prev.slice();
      next[idx] = msg;
      return next;
    });
    // Keep the pin snapshot aligned with live pin/unpin/delete, so the
    // banner's server-row overlay doesn't restore a pin that just changed.
    setRemotePins((prev) => {
      const idx = prev.findIndex((m) => m.id === msg.id);
      const stillPinned = Boolean(msg.pinned_at) && !msg.deleted_at;
      if (!stillPinned) {
        return idx === -1 ? prev : prev.filter((m) => m.id !== msg.id);
      }
      if (idx === -1) return [msg, ...prev];
      const existing = prev[idx];
      if (
        existing.pinned_at === msg.pinned_at &&
        existing.pinned_by === msg.pinned_by &&
        existing.body === msg.body &&
        existing.deleted_at === msg.deleted_at
      ) {
        return prev;
      }
      const next = prev.slice();
      next[idx] = { ...existing, ...msg };
      return next;
    });
  }, []);

  const onTyping = useCallback(
    (event: TypingEvent) => {
      if (event.user_id === currentUserId) return;
      setTypers((prev) => ({ ...prev, [event.user_id]: Date.now() }));
    },
    [currentUserId],
  );

  // Messages that arrive while the room is open are read the moment they
  // land — otherwise the unread badge for THIS room grows behind your back
  // and reappears the next time the list is refetched.
  const scheduleMarkRead = useCallback(() => {
    if (readOnly) return; // a non-member admin has no read state to update
    if (markReadTimerRef.current) clearTimeout(markReadTimerRef.current);
    markReadTimerRef.current = setTimeout(() => {
      void markRoomRead(roomId).catch(() => {});
    }, 800);
  }, [roomId, readOnly]);

  // The server snapshot can be stale twice over: the client router keeps
  // a visited room's payload for 30s (next.config staleTimes), and even a
  // fresh one predates the subscription by a network round-trip. Anything
  // inserted in between exists in the badge count but not in this list.
  // So the list never trusts the snapshot alone: every time the channel
  // (re)joins, it pulls what it may have missed before marking the room
  // read. The same routine self-heals a tab whose socket dropped.
  const reconcile = useCallback(async () => {
    // Read receipts / delivered stamps missed while the socket was down.
    void refreshMembers();
    // Pins made while this tab was away arrive with no message insert, so
    // the pin list is re-read on the same schedule.
    const pinsStarted = Date.now();
    void fetchPinnedMessages(supabase, roomId)
      .then((pins) => {
        remotePinsAtRef.current = pinsStarted;
        setRemotePins(pins);
        const byId = new Map(pins.map((p) => [p.id, p]));
        setMessages((prev) => {
          let changed = false;
          // 100 matches fetchPinnedMessages' cap. A short page is the full
          // pin set, so a pin that disappeared while we were away can drop.
          const listComplete = pins.length < 100;
          const next = prev.map((m) => {
            if ((localPinAtRef.current.get(m.id) ?? 0) > pinsStarted) return m;
            const remote = byId.get(m.id);
            if (remote?.pinned_at) {
              if ((m.pinned_at ?? "") >= remote.pinned_at) return m;
              changed = true;
              return {
                ...m,
                pinned_at: remote.pinned_at,
                pinned_by: remote.pinned_by,
              };
            }
            if (listComplete && m.pinned_at) {
              changed = true;
              return { ...m, pinned_at: null, pinned_by: null };
            }
            return m;
          });
          return changed ? next : prev;
        });
      })
      .catch(() => {});
    try {
      // Page forward until caught up: a snapshot from a long-idle tab can
      // be more than one fetch behind. The cursor has to move here —
      // lastCreatedAtRef is also written inside setState, which has not
      // flushed, so reading it each iteration would repeat the same page.
      // upsert (not merge) so an existing id still picks up edits, deletes,
      // and reactions that landed during the gap.
      let after = lastCreatedAtRef.current;
      for (let page = 0; page < 5; page++) {
        const newer = await fetchMessagesSince(supabase, roomId, after);
        newer.forEach(upsertMessage);
        if (newer.length === 0) break;
        after = newer[newer.length - 1].created_at;
        lastCreatedAtRef.current = after;
        if (newer.length < 100) break;
      }
      if (!readOnly) await markRoomRead(roomId);
    } catch {
      // ignore transient network errors
    }
  }, [supabase, roomId, upsertMessage, readOnly, refreshMembers]);

  // A re-render with a newer snapshot (revalidatePath after a membership
  // change) merges rather than replaces, so live messages survive.
  useEffect(() => {
    initialMessages.forEach(mergeMessage);
  }, [initialMessages, mergeMessage]);

  useEffect(() => {
    let cancelled = false;
    let channel: RealtimeChannel | null = null;

    (async () => {
      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = subscribeToRoomMessages(
        supabase,
        roomId,
        (msg) => {
          mergeMessage(msg);
          if (
            msg.sender_id !== currentUserId &&
            document.visibilityState === "visible"
          ) {
            scheduleMarkRead();
          }
        },
        onTyping,
        () => {
          if (!cancelled) void reconcile();
        },
        upsertMessage,
      );
      channelRef.current = channel;
    })();

    const onFocus = () => void reconcile();

    const onVisibility = () => {
      if (document.visibilityState === "visible") void onFocus();
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      channelRef.current = null;
      if (markReadTimerRef.current) clearTimeout(markReadTimerRef.current);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [
    supabase,
    roomId,
    mergeMessage,
    upsertMessage,
    onTyping,
    currentUserId,
    scheduleMarkRead,
    reconcile,
  ]);

  // Expire stale typing entries.
  useEffect(() => {
    if (Object.keys(typers).length === 0) return;
    const t = setInterval(() => {
      const now = Date.now();
      setTypers((prev) => {
        const entries = Object.entries(prev).filter(
          ([, ts]) => now - ts < TYPING_EXPIRE_MS,
        );
        return entries.length === Object.keys(prev).length
          ? prev
          : Object.fromEntries(entries);
      });
    }, 1000);
    return () => clearInterval(t);
  }, [typers]);

  const scrollToBottom = useCallback((smooth: boolean) => {
    setUnseenBelow(0);
    const el = streamRef.current;
    if (!el) return;
    // Prefer scrollTop on the stream itself. scrollIntoView on bottomRef
    // can stop short when paddingBottom / nested layout is still settling.
    const top = el.scrollHeight;
    if (smooth) el.scrollTo({ top, behavior: "smooth" });
    else el.scrollTop = top;
    nearBottomRef.current = true;
    setShowJump(false);
  }, []);

  // When the floating composer height changes (mount, reply bar, keyboard
  // safe-area, clock banner → real composer), re-pin to the bottom if the
  // reader was already there — otherwise the last bubble sits under the bar.
  useEffect(() => {
    if (!composerH) return;
    const el = streamRef.current;
    if (!el) return;
    if (!didInitScrollRef.current || nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      didInitScrollRef.current = true;
      nearBottomRef.current = true;
      setShowJump(false);
    }
  }, [composerH]);

  // First paint lands at the bottom instantly; afterwards only follow
  // new messages when the reader is already near the bottom (or the
  // message is their own) so scrollback is never yanked away.
  useEffect(() => {
    const el = streamRef.current;
    if (!el) return;
    if (!didInitScrollRef.current) {
      didInitScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      return;
    }
    const last = messages[messages.length - 1];
    if (nearBottomRef.current || last?.sender_id === currentUserId) {
      scrollToBottom(false);
    }
  }, [messages, currentUserId, scrollToBottom]);

  const onStreamScroll = useCallback(() => {
    const el = streamRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    nearBottomRef.current = distFromBottom < 140;
    setShowJump(distFromBottom > 200);
    if (distFromBottom < 140) setUnseenBelow(0);
  }, []);

  /** Scroll the stream to a message (reply quotes and the pinned banner).
   *  Flashes it so it's obvious which one you landed on. */
  const jumpToMessage = useCallback((id: string) => {
    const el = streamRef.current?.querySelector<HTMLElement>(
      `[data-mid="${id}"]`,
    );
    if (!el) {
      // Outside the loaded window — say so instead of doing nothing.
      setError("That message is further back. Load earlier messages to see it.");
      return;
    }
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("ring-2", "ring-amber-400", "rounded-2xl");
    setTimeout(
      () => el.classList.remove("ring-2", "ring-amber-400", "rounded-2xl"),
      1600,
    );
  }, []);

  /** Open a search (or deep-link) hit: keep loading earlier pages until the
   *  message is in the stream, then scroll to it. Contiguous history stays
   *  intact so day grouping and reply jumps still work. */
  const revealMessage = useCallback(
    async (id: string) => {
      setError(null);
      if (messagesRef.current.some((m) => m.id === id)) {
        // Let the stream paint, then flash the bubble.
        requestAnimationFrame(() => jumpToMessage(id));
        return;
      }

      setOlder((o) => ({ ...o, loading: true }));
      try {
        for (let i = 0; i < 40; i++) {
          if (messagesRef.current.some((m) => m.id === id)) break;
          const first = messagesRef.current[0];
          if (!first) break;
          const page = await fetchMessagesBefore(
            supabase,
            roomId,
            first.created_at,
            PAGE_SIZE,
          );
          if (page.length === 0) {
            setOlder({ has: false, loading: false });
            break;
          }
          const seen = new Set(messagesRef.current.map((m) => m.id));
          const prepend = page.filter((m) => !seen.has(m.id));
          const next = [...prepend, ...messagesRef.current];
          messagesRef.current = next;
          setMessages(next);
          setOlder({ has: page.length === PAGE_SIZE, loading: false });
          if (page.some((m) => m.id === id)) break;
          if (page.length < PAGE_SIZE) break;
        }
      } catch {
        setOlder((o) => ({ ...o, loading: false }));
      } finally {
        setOlder((o) => ({ ...o, loading: false }));
      }

      // Two frames so the newly prepended bubbles mount before we query them.
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      if (messagesRef.current.some((m) => m.id === id)) {
        jumpToMessage(id);
      } else {
        setError("Couldn't find that message in this chat's history.");
      }
    },
    [jumpToMessage, roomId, supabase],
  );

  const sign = useCallback<SignFn>(
    async (path) => {
      const { data } = await supabase.storage
        .from("attachments")
        .createSignedUrl(path, 3600);
      return data?.signedUrl ?? null;
    },
    [supabase],
  );

  /** Prepend one page of history, holding the reader's scroll position. */
  const loadOlder = useCallback(async () => {
    const el = streamRef.current;
    const first = messages[0];
    if (!el || !first || older.loading) return;
    setOlder((o) => ({ ...o, loading: true }));
    const prevHeight = el.scrollHeight;
    try {
      const page = await fetchMessagesBefore(
        supabase,
        roomId,
        first.created_at,
        PAGE_SIZE,
      );
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...page.filter((m) => !seen.has(m.id)), ...prev];
      });
      setOlder({ has: page.length === PAGE_SIZE, loading: false });
      requestAnimationFrame(() => {
        el.scrollTop += el.scrollHeight - prevHeight;
      });
    } catch (err) {
      setOlder((o) => ({ ...o, loading: false }));
      setError(
        err && typeof err === "object" && "message" in err && typeof err.message === "string"
          ? err.message
          : "Could not load earlier messages.",
      );
    }
  }, [messages, older.loading, supabase, roomId]);

  function autoresize() {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "0px";
    ta.style.height = `${Math.min(ta.scrollHeight, 128)}px`;
  }

  function noteTyping() {
    // Nobody can read what you are typing here, so announcing it only tells
    // the room who is filing something right now.
    if (ownMessagesOnly) return;
    const ch = channelRef.current;
    if (!ch) return;
    const now = Date.now();
    if (now - lastTypingSentRef.current > TYPING_THROTTLE_MS) {
      lastTypingSentRef.current = now;
      sendTyping(ch, currentUserId);
    }
  }

  // ── #6 mentions ─────────────────────────────────────────────
  // Match an active "@token" ending at the caret: the "@" must open the
  // word (line start or after whitespace) and hold no whitespace after it.
  function detectMention(value: string, caret: number) {
    const upto = value.slice(0, caret);
    const m = upto.match(/(?:^|\s)@([^\s@]*)$/);
    if (!m) return null;
    const query = m[1];
    return { query, start: caret - query.length - 1 };
  }

  const mentionMatches = useMemo(() => {
    if (!mention) return [];
    const q = mention.query.toLowerCase();
    return members
      .filter((m) => m.id !== currentUserId)
      .filter((m) => matchesName(m, q))
      .slice(0, 6);
  }, [mention, members, currentUserId]);

  useEffect(() => {
    setMentionIndex(0);
  }, [mention?.query]);

  function insertMention(member: RoomMemberView) {
    if (!mention) return;
    const before = body.slice(0, mention.start);
    const after = body.slice(mention.start + 1 + mention.query.length);
    const name = publicDisplayName(member);
    const token = `@${name} `;
    const next = before + token + after;
    recordedMentionsRef.current.set(member.id, name);
    setBody(next);
    setMention(null);
    const caret = (before + token).length;
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (ta) {
        ta.focus();
        ta.setSelectionRange(caret, caret);
        autoresize();
      }
    });
  }

  function insertEmoji(emoji: string) {
    const ta = taRef.current;
    const saved = emojiCaretRef.current;
    const start = saved?.start ?? ta?.selectionStart ?? body.length;
    const end = saved?.end ?? ta?.selectionEnd ?? start;
    emojiCaretRef.current = null;
    const next = body.slice(0, start) + emoji + body.slice(end);
    if (next.length > MAX_MESSAGE_CHARS) return;
    setBody(next);
    const caret = start + emoji.length;
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(caret, caret);
        autoresize();
      }
    });
  }

  // Only report ids whose "@Name" text still survives at send time — a
  // recorded mention whose text was deleted before sending is dropped.
  function collectMentions(text: string): string[] {
    const ids: string[] = [];
    recordedMentionsRef.current.forEach((name, id) => {
      if (text.includes(`@${name}`)) ids.push(id);
    });
    return Array.from(new Set(ids));
  }

  /**
   * Apply formatting to the composer selection. Wraps the selected text in a
   * delimiter, or prefixes each selected line for lists — so the toolbar is
   * just a shortcut for syntax people can also type by hand.
   */
  function applyFormat(kind: "bold" | "italic" | "underline" | "bullet" | "number") {
    const ta = taRef.current;
    if (!ta) return;
    const start = ta.selectionStart ?? 0;
    const end = ta.selectionEnd ?? 0;
    const selected = body.slice(start, end);

    let replacement: string;
    if (kind === "bullet" || kind === "number") {
      const lines = (selected || "").split(/\r?\n/);
      replacement = lines
        .map((line, i) => (kind === "bullet" ? `- ${line}` : `${i + 1}. ${line}`))
        .join("\n");
    } else {
      const mark = kind === "bold" ? "**" : kind === "underline" ? "__" : "*";
      replacement = `${mark}${selected}${mark}`;
    }

    const next = body.slice(0, start) + replacement + body.slice(end);
    if (next.length > MAX_MESSAGE_CHARS) return;
    setBody(next);
    requestAnimationFrame(() => {
      ta.focus();
      // Put the caret inside the marks when nothing was selected, so typing
      // continues in the new style.
      const caret = selected
        ? start + replacement.length
        : start + (kind === "bullet" ? 2 : kind === "number" ? 3 : replacement.length / 2);
      ta.setSelectionRange(caret, caret);
      autoresize();
    });
  }

  // ── #8 attachment staging (multiple) ────────────────────────
  function stageFiles(files: File[]) {
    if (files.length === 0) return;
    const additions: StagedItem[] = [];
    let rejection: string | null = null;
    for (const file of files) {
      const reason = rejectFile(file);
      if (reason) {
        rejection = rejection ?? reason;
        continue;
      }
      additions.push({
        id: crypto.randomUUID(),
        file,
        url: file.type.startsWith("image/") ? URL.createObjectURL(file) : null,
      });
    }
    setError(rejection);
    if (additions.length === 0) return;
    setStaged((prev) => [...prev, ...additions]);
    requestAnimationFrame(() => taRef.current?.focus());
  }

  function removeStaged(id: string) {
    setStaged((prev) => {
      const item = prev.find((s) => s.id === id);
      if (item?.url) URL.revokeObjectURL(item.url);
      return prev.filter((s) => s.id !== id);
    });
  }

  function cancelStaged() {
    setStaged((prev) => {
      prev.forEach((s) => {
        if (s.url) URL.revokeObjectURL(s.url);
      });
      return [];
    });
  }

  // Revoke any dangling preview URLs when the room unmounts.
  useEffect(
    () => () => {
      stagedRef.current.forEach((s) => {
        if (s.url) URL.revokeObjectURL(s.url);
      });
    },
    [],
  );

  // ── send (text / staged file share the composer) ────────────
  function submit(e: React.FormEvent | React.KeyboardEvent) {
    e.preventDefault();
    if (composerBlocked || sending || voiceBusy) return;
    if (staged.length > 0) void sendStaged();
    else void sendText();
  }

  async function sendText() {
    const text = body.trim();
    if (composerBlocked || !text || sending) return;
    if (text.length > MAX_MESSAGE_CHARS) {
      setError(
        `Messages are limited to ${MAX_MESSAGE_CHARS} characters (yours is ${text.length}).`,
      );
      return;
    }
    setSending(true);
    setError(null);

    const mentions = collectMentions(text);
    const payload: Record<string, unknown> = {
      room_id: roomId,
      sender_id: currentUserId,
      kind: "text",
      body: text,
    };
    if (replyTo) payload.reply_to = replyTo.id;
    if (mentions.length) payload.metadata = { mentions };

    const { data, error: insertError } = await supabase
      .from("messages")
      .insert(payload)
      .select("*")
      .single();

    setSending(false);
    if (insertError) {
      setError(insertError.message);
      return;
    }
    setBody("");
    setReplyTo(null);
    setMention(null);
    recordedMentionsRef.current.clear();
    requestAnimationFrame(autoresize);
    if (data) mergeMessage(data as Message);
    await markRoomRead(roomId).catch(() => {});
  }

  async function sendStaged() {
    if (composerBlocked || staged.length === 0 || sending) return;
    setSending(true);
    setError(null);

    const caption = body.trim();
    // Upload every file first; the message row only points at them.
    const uploaded: {
      path: string;
      name: string;
      size: number;
      mime: string | null;
    }[] = [];
    for (const item of staged) {
      const file = item.file;
      const path = `${roomId}/${crypto.randomUUID()}/${safeKeyName(file.name)}`;
      const { error: uploadError } = await supabase.storage
        .from("attachments")
        .upload(path, file, { contentType: file.type, upsert: false });
      if (uploadError) {
        setSending(false);
        setError(uploadError.message);
        return;
      }
      uploaded.push({
        path,
        name: file.name,
        size: file.size,
        mime: file.type || null,
      });
    }

    // The schema has single attachment_* columns: the first file fills
    // them; any extras ride along in metadata.attachments as an array.
    const [head, ...rest] = uploaded;
    const payload: Record<string, unknown> = {
      room_id: roomId,
      sender_id: currentUserId,
      kind: "file",
      body: caption.length > 0 ? caption : head.name,
      attachment_path: head.path,
      attachment_name: head.name,
      attachment_size: head.size,
      attachment_mime: head.mime,
    };
    if (rest.length > 0) payload.metadata = { attachments: rest };
    if (replyTo) payload.reply_to = replyTo.id;

    const { data, error: insertError } = await supabase
      .from("messages")
      .insert(payload)
      .select("*")
      .single();

    setSending(false);
    if (insertError) {
      setError(insertError.message);
      return;
    }
    cancelStaged();
    setBody("");
    setReplyTo(null);
    requestAnimationFrame(autoresize);
    if (data) mergeMessage(data as Message);
    await markRoomRead(roomId).catch(() => {});
  }

  async function sendVoice(file: File, duration: number) {
    if (composerBlocked) return;
    const blocked = rejectFile(file);
    if (blocked) {
      setError(blocked);
      throw new Error(blocked);
    }
    setSending(true);
    setError(null);

    const path = `${roomId}/${crypto.randomUUID()}/${safeKeyName(file.name)}`;
    const { error: uploadError } = await supabase.storage
      .from("attachments")
      .upload(path, file, { contentType: file.type, upsert: false });
    if (uploadError) {
      setSending(false);
      setError(uploadError.message);
      throw new Error(uploadError.message);
    }

    const { data, error: insertError } = await supabase
      .from("messages")
      .insert({
        room_id: roomId,
        sender_id: currentUserId,
        kind: "file",
        body: "Voice message",
        attachment_path: path,
        attachment_name: file.name,
        attachment_size: file.size,
        attachment_mime: file.type || "audio/webm",
        metadata: { voice: true, duration },
      })
      .select("*")
      .single();

    setSending(false);
    if (insertError) {
      setError(insertError.message);
      throw new Error(insertError.message);
    }
    if (data) mergeMessage(data as Message);
    await markRoomRead(roomId).catch(() => {});
  }

  // ── #7 edit / delete ────────────────────────────────────────
  async function saveEdit(msg: Message, nextBody: string) {
    const text = nextBody.trim();
    if (!text || actionBusy) return;
    setActionBusy(true);
    setError(null);
    const fd = new FormData();
    fd.set("message_id", msg.id);
    fd.set("room_id", roomId);
    fd.set("body", text);
    const res = await editMessage({}, fd);
    setActionBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    // Optimistic; the realtime UPDATE confirms the same row shortly after.
    upsertMessage({ ...msg, body: text, edited_at: new Date().toISOString() });
    setEditing(null);
  }

  async function removeMessage(msg: Message) {
    if (actionBusy) return;
    setActionBusy(true);
    setError(null);
    const fd = new FormData();
    fd.set("message_id", msg.id);
    fd.set("room_id", roomId);
    const res = await deleteMessage({}, fd);
    setActionBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    upsertMessage({ ...msg, deleted_at: new Date().toISOString() });
    if (editing === msg.id) setEditing(null);
    if (replyTo?.id === msg.id) setReplyTo(null);
  }

  // Pinned messages, newest pin first: every pin in the room, not just the
  // loaded window. Start from the loaded copy, then overlay the server pin
  // row when its pinned_at is newer so a pin made during a gap is not hidden
  // by a stale cached pinned_at. A newer local pin is left as-is.
  const pinnedMessages = useMemo(() => {
    const byId = new Map<string, Message>();
    messages.forEach((m) => byId.set(m.id, m));
    remotePins.forEach((m) => {
      const cached = byId.get(m.id);
      if (!cached) {
        byId.set(m.id, m);
        return;
      }
      if ((localPinAtRef.current.get(m.id) ?? 0) > remotePinsAtRef.current) {
        return;
      }
      const remoteAt = m.pinned_at ?? "";
      const cachedAt = cached.pinned_at ?? "";
      if (remoteAt < cachedAt) return;
      byId.set(m.id, {
        ...cached,
        pinned_at: m.pinned_at,
        pinned_by: m.pinned_by,
        body: m.body,
        deleted_at: cached.deleted_at ?? m.deleted_at,
      });
    });
    return [...byId.values()]
      .filter((m) => m.pinned_at && !m.deleted_at)
      .sort((a, b) => (b.pinned_at ?? "").localeCompare(a.pinned_at ?? ""));
  }, [messages, remotePins]);

  // Arriving from a search result: ?m=<id> asks us to reveal that message,
  // loading earlier pages when it sits outside the first window.
  const focusMessageId = searchParams.get("m");
  const focusedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!focusMessageId || focusedRef.current === focusMessageId) return;
    focusedRef.current = focusMessageId;
    void revealMessage(focusMessageId);
  }, [focusMessageId, revealMessage]);

  /** Pinning is an admin/manager privilege; the RPC enforces it too. */
  const canPinMessages =
    hasAdminPowers(currentUserRole) || currentUserRole === "manager";
  const appointmentCount =
    rooms.find((r) => r.room_id === roomId)?.appointment_count ?? null;
  /** Assistants, managers, and under agents book in their agent groups. */
  const groupAppointments =
    roomType === "agent_workspace" &&
    (currentUserRole === "assistant" ||
      currentUserRole === "manager" ||
      currentUserRole === "under_agent");
  const canOpenAppointments =
    roomType === "agent_workspace" &&
    (hasAdminPowers(currentUserRole) ||
      currentUserRole === "manager" ||
      currentUserRole === "assistant" ||
      currentUserRole === "agent" ||
      currentUserRole === "under_agent" ||
      currentUserRole === "leader");
  const showClock =
    roomType === "agent_workspace" &&
    (currentUserRole === "assistant" || currentUserRole === "manager");
  /** null until AgentGroupClockBar finishes its first load (no composer flash). */
  const [clockedIn, setClockedIn] = useState<boolean | null>(
    showClock ? null : true,
  );
  /** Manager/Admin grant: type while still clocked out (does not clock in). */
  const [typingAccess, setTypingAccess] = useState(false);
  /** Assistants only: clocked out removes the composer unless typing access. */
  const assistantLocked =
    showClock &&
    currentUserRole === "assistant" &&
    clockedIn === false &&
    !typingAccess;
  const clockPending =
    showClock && currentUserRole === "assistant" && clockedIn === null;
  const composerBlocked = assistantLocked || clockPending;

  useEffect(() => {
    if (roomType !== "agent_workspace" || currentUserRole !== "assistant") {
      setTypingAccess(false);
      return;
    }
    let cancelled = false;
    let channel: RealtimeChannel | null = null;
    const client = createClient();

    void (async () => {
      const { data } = await client.rpc("get_my_typing_access", {
        p_room: roomId,
      });
      if (cancelled) return;
      setTypingAccess(data === true);

      await ensureRealtimeAuth(client);
      if (cancelled) return;
      channel = client
        .channel(`my-typing-access-${roomId}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "assistant_typing_access",
            filter: `user_id=eq.${currentUserId}`,
          },
          (payload) => {
            const row = (payload.new ?? payload.old) as {
              room_id?: string;
            } | null;
            if (row?.room_id && row.room_id !== roomId) return;
            if (payload.eventType === "DELETE") {
              // Only clear when this room's grant is removed.
              const old = payload.old as { room_id?: string } | null;
              if (old?.room_id && old.room_id !== roomId) return;
              setTypingAccess(false);
              return;
            }
            setTypingAccess(true);
          },
        )
        .subscribe();
    })();

    return () => {
      cancelled = true;
      if (channel) void client.removeChannel(channel);
    };
  }, [roomId, roomType, currentUserRole, currentUserId]);

  async function togglePin(msg: Message) {
    if (actionBusy) return;
    setActionBusy(true);
    setError(null);
    const fd = new FormData();
    fd.set("message_id", msg.id);
    fd.set("room_id", roomId);
    fd.set("pinned", msg.pinned_at ? "false" : "true");
    const res = await setMessagePinned({}, fd);
    setActionBusy(false);
    if (res.error) {
      setError(res.error);
      return;
    }
    // Optimistic; the realtime UPDATE confirms the same row shortly after.
    upsertMessage({
      ...msg,
      pinned_at: msg.pinned_at ? null : new Date().toISOString(),
      pinned_by: msg.pinned_at ? null : currentUserId,
    });
  }

  // Reactions: shown at once, then the realtime UPDATE carries the stored
  // set (to everyone, this tab included).
  async function react(msg: Message, emoji: string) {
    if (msg.deleted_at || msg.kind === "system") return;
    const before = msg.reactions ?? null;
    const next = toggledReactions(before, emoji, currentUserId);
    upsertMessage({ ...msg, reactions: next });
    const { error: rpcError } = await supabase.rpc("toggle_reaction", {
      p_message: msg.id,
      p_emoji: emoji,
    });
    if (rpcError) {
      upsertMessage({ ...msg, reactions: before });
      setError(rpcError.message || "Could not add the reaction.");
    }
  }

  const canDeleteMessage = useCallback(
    (msg: Message) =>
      !msg.deleted_at &&
      msg.kind !== "system" &&
      (msg.sender_id === currentUserId ||
        hasAdminPowers(currentUserRole) ||
        currentUserRole === "manager" ||
        myRole === "admin"),
    [currentUserId, currentUserRole, myRole],
  );

  // Typing is a broadcast, not a row, so RLS never filtered it: ignore it
  // here too, in case a tab on an older build is still sending.
  const typingNames = (ownMessagesOnly ? [] : Object.keys(typers))
    .map((id) => memberMap.get(id))
    .filter((n): n is string => Boolean(n));
  const typingLabel =
    typingNames.length > 0
      ? `${typingNames[0].split(" ")[0]}${
          typingNames.length > 1 ? ` +${typingNames.length - 1}` : ""
        } is typing…`
      : null;

  return (
    <div className="relative flex h-full flex-col bg-desk-page">
      {/* ── Header ─────────────────────────────────────────────── */}
      <div className="flex h-16 shrink-0 items-center gap-1.5 border-b border-desk-border bg-desk-alt px-1.5 pt-[env(safe-area-inset-top)] sm:px-3">
        {leading === "account" ? (
          <Link
            href="/account"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[9px] text-desk-text hover:bg-desk-hover"
            aria-label="Your account"
          >
            <CircleUserRound className="size-6" />
          </Link>
        ) : (
          <Link
            href="/rooms"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[9px] text-desk-text hover:bg-desk-hover sm:hidden"
            aria-label="Back to chats"
          >
            <ChevronLeft className="size-6" />
          </Link>
        )}

        {roomType === "dm" ? (
          <span className="relative ml-1 shrink-0 sm:ml-0">
            <Avatar name={roomName} size="sm" userId={dmOtherUserId} />
            <PresenceDot
              online={dmOtherOnline}
              className="absolute -bottom-0.5 -right-0.5 ring-2 ring-desk-alt"
            />
          </span>
        ) : roomAvatarUrl ? (
          <span className="ml-1 shrink-0 sm:ml-0">
            <Avatar name={roomName} size="sm" src={roomAvatarUrl} />
          </span>
        ) : (
          <span className="ml-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border border-desk-accent-border bg-desk-accent-soft text-desk-accent-text sm:ml-0">
            <Hash className="size-[18px]" strokeWidth={1.75} />
          </span>
        )}

        <div className="ml-1 min-w-0 flex-1">
          <h1 className="truncate text-[16px] font-bold leading-tight text-desk-text">
            {roomName}
          </h1>
          {typingLabel ? (
            <p className="truncate text-[12px] font-medium text-desk-accent-text">
              {typingLabel}
            </p>
          ) : roomType === "dm" ? (
            <p
              className={`text-[12px] ${
                dmOtherOnline ? "font-medium text-desk-success" : "text-desk-muted"
              }`}
            >
              {dmOtherOnline ? "Online" : "Offline"}
            </p>
          ) : (
            <p className="truncate text-[12px] text-desk-muted">
              {members.length} members
            </p>
          )}
        </div>

        {roomType !== "dm" && !readOnly && (
          <JoinCallButton
            roomId={roomId}
            roomName={roomName}
            refreshKey={lastCallEventId}
          />
        )}
        {roomType !== "dm" && (
          <button
            type="button"
            onClick={() => setRoomSearchOpen(true)}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[9px] text-desk-muted hover:bg-desk-hover hover:text-desk-text"
            aria-label="Search this chat"
            title="Search this chat"
          >
            <Search className="size-5" />
          </button>
        )}
        {roomId === SCREEN_SHARE_ROOM_ID && canManageScreenShareRoster(currentUserRole) && (
          <ScreenShareRosterButton members={members} />
        )}
        {canOpenAppointments && (
          <Link
            href={`/rooms/${roomId}/appointments`}
            className="flex h-10 shrink-0 items-center justify-center gap-1 rounded-[9px] border border-desk-accent-border bg-desk-accent-soft px-2.5 text-desk-accent-text hover:brightness-110 sm:text-[13px] sm:font-semibold"
            aria-label="Appointments"
            title={
              appointmentCount != null
                ? `${appointmentCount} booked today (12:00 AM–12:00 AM US Eastern)`
                : "Appointments"
            }
          >
            <CalendarDays className="size-5" />
            {appointmentCount != null && (
              <span className="hidden tabular-nums sm:inline">{appointmentCount}</span>
            )}
          </Link>
        )}
        {!dmBlocked && (
          <CallButton
            roomId={roomId}
            roomName={roomName}
            roomType={roomType}
            currentUserId={currentUserId}
            currentUserRole={currentUserRole}
            // Deactivated accounts can't answer — never offer them.
            members={members.filter((m) => m.is_active !== false)}
          />
        )}
        <button
          type="button"
          onClick={() => startTransition(() => setShowMembers(true))}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[9px] text-desk-muted hover:bg-desk-hover hover:text-desk-text"
          aria-label="Conversation details"
        >
          <Info className="size-5" />
        </button>
      </div>

      {showClock && (
        <AgentGroupClockBar
          roomId={roomId}
          userId={currentUserId}
          userRole={currentUserRole === "manager" ? "manager" : "assistant"}
          onChange={setClockedIn}
        />
      )}

      {/* ── Pinned messages ────────────────────────────────────── */}
      {pinnedMessages.length > 0 && (
        <div className="shrink-0 border-b border-amber-200/70 bg-amber-50/80 dark:border-amber-900/50 dark:bg-amber-950/40">
          <div className="flex items-start gap-2 px-3 py-2">
            <Pin className="mt-0.5 size-[15px] shrink-0 text-amber-700 dark:text-amber-300" />
            <ul className="max-h-48 min-w-0 flex-1 space-y-1 overflow-y-auto">
              {(showAllPins ? pinnedMessages : pinnedMessages.slice(0, 3)).map((m) => (
                <li key={m.id} className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => jumpToMessage(m.id)}
                    className="min-w-0 flex-1 truncate text-left text-[13px] text-amber-950 hover:underline dark:text-amber-100"
                    title="Jump to this message"
                  >
                    <span className="font-medium">
                      {m.sender_id
                        ? (memberMap.get(m.sender_id) ?? "Member")
                        : "System"}
                      :
                    </span>{" "}
                    {messageSnippet(m)}
                  </button>
                  {canPinMessages && !readOnly && (
                    <button
                      type="button"
                      onClick={() => void togglePin(m)}
                      className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-amber-800 hover:bg-amber-100 dark:text-amber-300 dark:hover:bg-amber-900/40"
                    >
                      Unpin
                    </button>
                  )}
                </li>
              ))}
              {pinnedMessages.length > 3 && (
                <li>
                  <button
                    type="button"
                    onClick={() => setShowAllPins((v) => !v)}
                    className="text-[11px] font-medium text-amber-800 hover:underline dark:text-amber-300"
                  >
                    {showAllPins
                      ? "Show fewer"
                      : `+${pinnedMessages.length - 3} more pinned`}
                  </button>
                </li>
              )}
            </ul>
          </div>
        </div>
      )}

      {/* ── Message stream ─────────────────────────────────────── */}
      <div className="relative min-h-0 flex-1">
        {backgroundUrl && (
          <>
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 bg-cover bg-center"
              style={{
                backgroundImage: `url("${backgroundUrl.replace(/"/g, "%22")}")`,
              }}
            />
            {/* Scrim: message bubbles must stay legible over any photo. */}
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 bg-desk-page/80"
            />
          </>
        )}
        <div
          ref={streamRef}
          onScroll={onStreamScroll}
          className="relative h-full overflow-y-auto overscroll-contain px-3 py-3 sm:px-6"
          style={
            composerH
              ? {
                  // Extra slack so the last bubble clears the glass composer
                  // (shadow / safe-area) when scrolled fully down.
                  paddingBottom: composerH + 20,
                  scrollPaddingBottom: composerH + 8,
                }
              : undefined
          }
        >
          <div className="mx-auto w-full max-w-3xl">
          {ownMessagesOnly &&
            !readOnly &&
            !hasAdminPowers(currentUserRole) &&
            currentUserRole !== "manager" && (
              // Without this, 36 people open the room, find every colleague's
              // message gone, and report it as lost data.
              <p className="mx-auto mb-3 max-w-md rounded-[10px] border border-desk-accent-border bg-desk-accent-soft px-3 py-2 text-center text-[12px] leading-snug text-desk-accent-text">
                Only you, managers and administrators can see what you post
                here. Other people&apos;s messages are hidden from you, and
                yours from them.
              </p>
            )}
          {older.has && (
            <div className="flex justify-center py-3">
              <button
                type="button"
                onClick={() => void loadOlder()}
                disabled={older.loading}
                className="rounded-full border border-desk-border bg-desk-panel px-3.5 py-1.5 text-[12px] font-medium text-desk-secondary hover:bg-desk-hover disabled:opacity-50"
              >
                {older.loading ? "Loading…" : "Load earlier messages"}
              </button>
            </div>
          )}
          {sections.map((day) => (
            <div key={day.key}>
              <div className="my-3 flex justify-center">
                <span
                  suppressHydrationWarning
                  className="rounded-full border border-desk-border bg-desk-soft px-3 py-1 text-[11px] font-medium text-desk-muted"
                >
                  {day.label}
                </span>
              </div>
              {day.groups.map((g) => {
                if (g.kind === "system") {
                  return (
                    <div key={g.key} className="flex justify-center py-1.5">
                      <span className="rounded-full bg-desk-soft px-3 py-1 text-[11px] text-desk-muted">
                        {g.message.body}
                      </span>
                    </div>
                  );
                }
                const mine = g.senderId === currentUserId;
                const last = g.messages[g.messages.length - 1];
                if (mine) {
                  return (
                    <div key={g.key} className="mt-3 flex flex-col items-end">
                      {g.messages.map((msg, i) => (
                        <div
                          key={msg.id}
                          data-mid={msg.id}
                          className="group mt-[3px] flex max-w-[85%] flex-row-reverse items-center gap-1 sm:max-w-[70%]"
                        >
                          <div className="min-w-0">
                            {editing === msg.id ? (
                              <EditBox
                                initial={msg.body}
                                busy={actionBusy}
                                onCancel={() => setEditing(null)}
                                onSave={(v) => void saveEdit(msg, v)}
                              />
                            ) : (
                              <Bubble
                                msg={msg}
                                mine
                                tail={i === g.messages.length - 1}
                                sign={sign}
                                repliedMsg={
                                  msg.reply_to
                                    ? (msgById.get(msg.reply_to) ?? null)
                                    : null
                                }
                                repliedName={repliedName(msg, msgById, memberMap)}
                                mentionsMe={mentionsUser(msg, currentUserId)}
                                mentionMap={mentionMap}
                                onJumpToReply={
                                  msg.reply_to
                                    ? () => void revealMessage(msg.reply_to!)
                                    : undefined
                                }
                                onMediaLoad={() => {
                                  if (nearBottomRef.current)
                                    scrollToBottom(false);
                                }}
                              />
                            )}
                            <MessageReactions
                              msg={msg}
                              mine
                              currentUserId={currentUserId}
                              names={memberMap}
                              disabled={readOnly}
                              onToggle={(e) => void react(msg, e)}
                            />
                            {!msg.deleted_at && (
                              <SeenByAvatars
                                mine
                                readers={seenByMembers(
                                  msg.created_at,
                                  msg.sender_id,
                                  members,
                                  ownMessagesOnly,
                                )}
                                onOpen={() => setSeenFor(msg)}
                              />
                            )}
                          </div>
                          {!msg.deleted_at && editing !== msg.id && (
                            <MessageActions
                              align="right"
                              canReply={!readOnly && !formRoom}
                              canEdit={!readOnly && msg.kind === "text"}
                              canReact={!readOnly}
                              onReact={(e) => void react(msg, e)}
                              canDelete={canDeleteMessage(msg)}
                              canPin={canPinMessages && !readOnly && !msg.deleted_at}
                              pinned={Boolean(msg.pinned_at)}
                              onReply={() => setReplyTo(msg)}
                              onEdit={() => {
                                // A form post is corrected with its form, so
                                // its Excel row and the chat stay the same.
                                const ev = formEvent(msg);
                                if (ev) setFormEdit({ kind: ev, id: msg.id });
                                else setEditing(msg.id);
                              }}
                              onDelete={() => void removeMessage(msg)}
                              onTogglePin={() => void togglePin(msg)}
                              onSeenBy={() => setSeenFor(msg)}
                              reactions={msg.reactions}
                              reactionNames={memberMap}
                              currentUserId={currentUserId}
                            />
                          )}
                        </div>
                      ))}
                      <p
                        suppressHydrationWarning
                        className="mt-1 flex items-center gap-1 text-[11px] tabular-nums text-desk-faint"
                      >
                        {formatMsgTime(last.created_at)}
                        {!last.deleted_at && (
                          <MessageStatus
                            status={deliveryStatus(
                              last.created_at,
                              members,
                              currentUserId,
                            )}
                          />
                        )}
                      </p>
                    </div>
                  );
                }
                const name = g.senderId
                  ? (memberMap.get(g.senderId) ?? "Member")
                  : "";
                const first = g.messages[0];
                return (
                  <div key={g.key} className="mt-3 flex gap-2">
                    <div className="w-8 shrink-0 pt-0.5">
                      <Avatar
                        name={name}
                        size="sm"
                        userId={g.senderId}
                        className="!h-8 !w-8 !text-[11px]"
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="flex items-baseline gap-2 pl-0.5">
                        <span className="truncate text-[13px] font-semibold text-desk-accent-text">
                          {name}
                        </span>
                        <span
                          suppressHydrationWarning
                          className="shrink-0 text-[11px] tabular-nums text-desk-muted"
                        >
                          {formatMsgTime(first.created_at)}
                        </span>
                      </p>
                      {g.messages.map((msg, i) => (
                        <div
                          key={msg.id}
                          data-mid={msg.id}
                          className="group mt-[3px] flex max-w-[85%] items-center gap-1 sm:max-w-[70%]"
                        >
                          <div className="min-w-0">
                            <Bubble
                              msg={msg}
                              mine={false}
                              tail={i === g.messages.length - 1}
                              sign={sign}
                              repliedMsg={
                                msg.reply_to
                                  ? (msgById.get(msg.reply_to) ?? null)
                                  : null
                              }
                              repliedName={repliedName(msg, msgById, memberMap)}
                              mentionsMe={mentionsUser(msg, currentUserId)}
                              mentionMap={mentionMap}
                              onJumpToReply={
                                msg.reply_to
                                  ? () => void revealMessage(msg.reply_to!)
                                  : undefined
                              }
                              onMediaLoad={() => {
                                if (nearBottomRef.current)
                                  scrollToBottom(false);
                              }}
                            />
                            <MessageReactions
                              msg={msg}
                              mine={false}
                              currentUserId={currentUserId}
                              names={memberMap}
                              disabled={readOnly}
                              onToggle={(e) => void react(msg, e)}
                            />
                          </div>
                          {!msg.deleted_at && (
                            <MessageActions
                              align="left"
                              canReply={!readOnly && !formRoom}
                              // Admins and managers may correct anyone's form post.
                              canEdit={!readOnly && canPinMessages && formEvent(msg) !== null}
                              canReact={!readOnly}
                              onReact={(e) => void react(msg, e)}
                              canDelete={canDeleteMessage(msg)}
                              canPin={canPinMessages && !readOnly && !msg.deleted_at}
                              pinned={Boolean(msg.pinned_at)}
                              onReply={() => setReplyTo(msg)}
                              onEdit={() => {
                                const ev = formEvent(msg);
                                if (ev) setFormEdit({ kind: ev, id: msg.id });
                              }}
                              onDelete={() => void removeMessage(msg)}
                              onTogglePin={() => void togglePin(msg)}
                              onSeenBy={() => setSeenFor(msg)}
                              reactions={msg.reactions}
                              reactionNames={memberMap}
                              currentUserId={currentUserId}
                            />
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
          <div ref={bottomRef} className="h-px" />
          </div>
        </div>
        {showJump && (
          <button
            type="button"
            onClick={() => scrollToBottom(true)}
            aria-label={
              unseenBelow > 0
                ? `${unseenBelow} new message${unseenBelow === 1 ? "" : "s"} — jump to latest`
                : "Jump to latest messages"
            }
            style={{ bottom: composerH + 16 }}
            className={`absolute right-4 z-10 flex items-center justify-center gap-1.5 rounded-full border shadow-md backdrop-blur transition active:scale-95 ${
              unseenBelow > 0
                ? "h-10 border-transparent bg-desk-accent px-3.5 text-[13px] font-semibold text-desk-on-accent hover:brightness-110"
                : "h-10 w-10 border-desk-border bg-desk-panel text-desk-text hover:bg-desk-hover"
            }`}
          >
            {unseenBelow > 0 && (
              <span className="tabular-nums">
                {unseenBelow > 99 ? "99+" : unseenBelow} new
              </span>
            )}
            <ChevronDown className="size-5" />
          </button>
        )}
      </div>

      {dmBlocked && !readOnly && (
        <div
          ref={bindComposer}
          className="absolute inset-x-0 bottom-0 z-20 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-3"
        >
          <p className="mx-auto w-full max-w-3xl rounded-[12px] border border-desk-border bg-desk-panel px-4 py-3 text-center text-[13px] text-desk-muted">
            Agents and assistants can&apos;t message or call each other privately.
            Use the agent group instead.
          </p>
        </div>
      )}

      {clockPending && !readOnly && (
        <div
          ref={bindComposer}
          className="absolute inset-x-0 bottom-0 z-20 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-3"
        >
          <p className="mx-auto w-full max-w-3xl rounded-[12px] border border-desk-border bg-desk-panel px-4 py-3 text-center text-[13px] text-desk-muted">
            Loading clock…
          </p>
        </div>
      )}

      {assistantLocked && !readOnly && (
        <div
          ref={bindComposer}
          className="absolute inset-x-0 bottom-0 z-20 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-3"
        >
          <p className="mx-auto w-full max-w-3xl rounded-[12px] border border-desk-border bg-desk-panel px-4 py-3 text-center text-[13px] text-desk-muted">
            You&apos;re clocked out. Press Clocking in! to type in this group, or
            ask a manager to allow typing while clocked out.
          </p>
        </div>
      )}

      {/* ── Composer (hidden for a read-only admin preview) ────── */}
      {!readOnly && !dmBlocked && !assistantLocked && !clockPending && (
      <div
        ref={bindComposer}
        className="absolute inset-x-0 bottom-0 z-20 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-3"
      >
        {error && (
          <p className="mx-auto mb-2 w-full max-w-3xl rounded-lg bg-red-50 px-3 py-2 text-[13px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </p>
        )}
        {formRoom ? (
          // An appointments or reports group takes its form only: no free
          // text, files or voice — every post goes through the form.
          <div className="mx-auto flex w-full max-w-3xl justify-center">
            <button
              type="button"
              onClick={() => setApptOpen(true)}
              className="flex h-12 items-center gap-2 rounded-[10px] bg-desk-accent px-6 text-[15px] font-semibold text-desk-on-accent shadow-soft transition-[transform,filter] hover:brightness-110 active:scale-95"
            >
              {reportForm ? (
                <ClipboardList className="size-5" />
              ) : (
                <CalendarPlus className="size-5" />
              )}
              {reportForm ? "New report" : "New appointment"}
            </button>
            {apptOpen && reportForm && (
              <ReportForm roomId={roomId} onClose={() => setApptOpen(false)} />
            )}
            {apptOpen && !reportForm && (
              <AppointmentForm
                roomId={roomId}
                dialerName={memberMap.get(currentUserId) ?? ""}
                canManageAgents={canPinMessages}
                currentUserId={currentUserId}
                dialers={canPinMessages ? apptDialers : undefined}
                onClose={() => setApptOpen(false)}
              />
            )}
          </div>
        ) : (
        <>
        {replyTo && (
          <div className="mx-auto mb-2 flex w-full max-w-3xl items-center gap-2 rounded-[12px] border border-desk-border bg-desk-panel px-3.5 py-2">
            <div className="min-w-0 flex-1">
              <p className="text-[12px] font-semibold text-desk-accent-text">
                Replying to{" "}
                {replyTo.sender_id
                  ? (memberMap.get(replyTo.sender_id) ?? "Member")
                  : "System"}
              </p>
              <p className="truncate text-[13px] text-desk-muted">
                {messageSnippet(replyTo)}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setReplyTo(null)}
              aria-label="Cancel reply"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[9px] text-desk-muted hover:bg-desk-hover hover:text-desk-text"
            >
              <X className="size-[18px]" />
            </button>
          </div>
        )}
        <StagedAttachments items={staged} onRemove={removeStaged} />
        {groupAppointments && apptOpen && (
          <AppointmentForm
            roomId={roomId}
            dialerName={memberMap.get(currentUserId) ?? ""}
            agentGroup
            onClose={() => setApptOpen(false)}
          />
        )}
        <div className="mx-auto mb-1.5 flex w-fit max-w-full flex-wrap items-center justify-center gap-1.5">
        {groupAppointments && (
          <button
            type="button"
            onClick={() => setApptOpen(true)}
            className="flex h-9 items-center gap-1.5 rounded-full border border-desk-accent-border bg-desk-accent-soft px-3.5 text-[13px] font-semibold text-desk-accent-text transition-transform active:scale-95"
          >
            <CalendarPlus className="size-4" />
            New appointment
          </button>
        )}
        <div className="hidden w-fit items-center gap-0.5 rounded-full border border-desk-border bg-desk-panel px-1.5 py-1 sm:flex">
          {(
            [
              { kind: "bold", label: "Bold", Icon: Bold },
              { kind: "italic", label: "Italic", Icon: Italic },
              { kind: "underline", label: "Underline", Icon: Underline },
              { kind: "bullet", label: "Bulleted list", Icon: List },
              { kind: "number", label: "Numbered list", Icon: ListOrdered },
            ] as const
          ).map(({ kind, label, Icon }) => (
            <button
              key={kind}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyFormat(kind)}
              aria-label={label}
              title={label}
              className="flex h-7 w-7 items-center justify-center rounded-full text-desk-muted transition-colors hover:bg-desk-hover hover:text-desk-text"
            >
              <Icon className="size-4" />
            </button>
          ))}
        </div>
        <details className="relative sm:hidden">
          <summary className="flex h-9 w-9 list-none items-center justify-center rounded-full border border-desk-border bg-desk-panel text-[13px] font-semibold text-desk-secondary [&::-webkit-details-marker]:hidden">
            Aa
          </summary>
          <div className="absolute bottom-full left-1/2 z-20 mb-2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-desk-border bg-desk-panel px-1.5 py-1 shadow-lift">
            {(
              [
                { kind: "bold", label: "Bold", Icon: Bold },
                { kind: "italic", label: "Italic", Icon: Italic },
                { kind: "underline", label: "Underline", Icon: Underline },
                { kind: "bullet", label: "Bulleted list", Icon: List },
                { kind: "number", label: "Numbered list", Icon: ListOrdered },
              ] as const
            ).map(({ kind, label, Icon }) => (
              <button
                key={kind}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyFormat(kind)}
                aria-label={label}
                title={label}
                className="flex h-8 w-8 items-center justify-center rounded-full text-desk-muted hover:bg-desk-hover hover:text-desk-text"
              >
                <Icon className="size-4" />
              </button>
            ))}
          </div>
        </details>
        </div>
        <form
          onSubmit={submit}
          className="mx-auto flex w-full max-w-3xl items-end gap-1.5"
        >
          <input
            ref={fileRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              if (files.length) stageFiles(files);
              e.target.value = "";
            }}
          />
          <button
            type="button"
            disabled={sending || voiceBusy}
            onClick={() => fileRef.current?.click()}
            className="flex h-[46px] w-[46px] shrink-0 items-center justify-center rounded-full border border-desk-border bg-desk-panel text-desk-secondary transition-transform active:scale-95 hover:text-desk-text disabled:opacity-40"
            aria-label="Attach file"
          >
            <Paperclip className="size-[21px]" />
          </button>
          <EmojiPicker
            disabled={sending || voiceBusy}
            onBeforeOpen={() => {
              const ta = taRef.current;
              if (!ta) return;
              emojiCaretRef.current = {
                start: ta.selectionStart ?? body.length,
                end: ta.selectionEnd ?? body.length,
              };
            }}
            onPick={insertEmoji}
          />
          {voiceBusy ? null : (
          <div className="relative flex min-h-[46px] flex-1 items-end rounded-full border border-desk-border bg-desk-panel px-4 py-2.5 transition-[border-color] focus-within:border-desk-accent">
            <MentionPopup
              matches={mentionMatches}
              activeIndex={mentionIndex}
              onSelect={insertMention}
              onHover={setMentionIndex}
            />
            <textarea
              ref={taRef}
              value={body}
              onChange={(e) => {
                const val = e.target.value;
                setBody(val);
                autoresize();
                if (val.trim()) noteTyping();
                const caret = e.target.selectionStart ?? val.length;
                setMention(detectMention(val, caret));
              }}
              onFocus={() => {
                // Keep the latest messages visible above the keyboard.
                setTimeout(() => {
                  if (nearBottomRef.current) scrollToBottom(false);
                }, 250);
              }}
              rows={1}
              maxLength={MAX_MESSAGE_CHARS}
              placeholder={staged.length > 0 ? "Add a caption…" : "Message"}
              className="max-h-32 w-full resize-none bg-transparent text-[14.5px] leading-snug text-desk-text outline-none placeholder:text-desk-placeholder"
              onKeyDown={(e) => {
                if (mention && mentionMatches.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMentionIndex((i) => (i + 1) % mentionMatches.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIndex(
                      (i) =>
                        (i - 1 + mentionMatches.length) % mentionMatches.length,
                    );
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const pick = mentionMatches[mentionIndex] ?? mentionMatches[0];
                    if (pick) insertMention(pick);
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setMention(null);
                    return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submit(e);
                }
              }}
            />
          </div>
          )}
          {!voiceBusy && (body.trim() || staged.length > 0) ? (
          <button
            type="submit"
            disabled={sending || (staged.length === 0 && !body.trim())}
            className="flex h-[46px] w-[46px] shrink-0 animate-in zoom-in-75 fade-in items-center justify-center rounded-full bg-desk-accent text-desk-on-accent transition-[opacity,transform,background-color] duration-150 hover:brightness-110 active:scale-95 disabled:opacity-40 motion-reduce:animate-none"
            aria-label="Send"
          >
            <SendHorizontal className="size-5" />
          </button>
          ) : (
            <VoiceRecorder
              disabled={sending}
              callActive={callPhase !== "idle"}
              onBusyChange={setVoiceBusy}
              onSend={sendVoice}
              onError={setError}
            />
          )}
        </form>
        {/* Only appears as the limit comes into view, so it never nags. */}
        {body.length >= COUNTER_VISIBLE_FROM && (
          <p
            className={`glass ml-auto mt-1 w-fit rounded-full px-2.5 py-0.5 text-right text-[11px] tabular-nums ${
              body.length >= MAX_MESSAGE_CHARS
                ? "font-semibold text-red-600 dark:text-red-400"
                : "text-desk-muted"
            }`}
          >
            {body.length} / {MAX_MESSAGE_CHARS}
          </p>
        )}
        </>
        )}
      </div>
      )}

      {roomType !== "dm" && (
        <RoomSearch
          roomId={roomId}
          open={roomSearchOpen}
          onClose={() => setRoomSearchOpen(false)}
          onOpenMessage={(messageId) => void revealMessage(messageId)}
        />
      )}
      {formEdit?.kind === "appointment" && (
        <AppointmentForm
          roomId={roomId}
          dialerName={memberMap.get(currentUserId) ?? ""}
          canManageAgents={canPinMessages}
          agentGroup={roomType === "agent_workspace"}
          editMessageId={formEdit.id}
          onClose={() => setFormEdit(null)}
        />
      )}
      {seenFor && (
        <SeenByDialog
          message={seenFor}
          members={members}
          ownMessagesOnly={ownMessagesOnly}
          onClose={() => setSeenFor(null)}
        />
      )}
      {formEdit?.kind === "report" && (
        <ReportForm roomId={roomId} editMessageId={formEdit.id} onClose={() => setFormEdit(null)} />
      )}

      {/* ── Details sheet ──────────────────────────────────────── */}
      <Sheet
        open={showMembers}
        onOpenChange={(open) => {
          setShowMembers(open);
          if (!open) setDetailsTab("members");
        }}
      >
        <SheetContent
          side="right"
          className="w-[88%] gap-0 bg-desk-panel sm:max-w-sm"
        >
          {detailsTab === "counts" ? (
            <>
              <SheetHeader className="border-b border-desk-border">
                <SheetTitle>Details</SheetTitle>
                <SheetDescription>How many each person posted</SheetDescription>
              </SheetHeader>
              <DetailsTabs
                value={detailsTab}
                onChange={setDetailsTab}
                showCounts={ownMessagesOnly}
              />
              {reportForm ? (
                <ReportTotals roomId={roomId} />
              ) : (
                <PostCounts roomId={roomId} excel={appointmentForm} reviewer={canPinMessages} />
              )}
            </>
          ) : detailsTab === "media" ? (
            <>
              <SheetHeader className="border-b border-desk-border">
                <SheetTitle>Details</SheetTitle>
                <SheetDescription>Shared files and links</SheetDescription>
              </SheetHeader>
              <DetailsTabs
                value={detailsTab}
                onChange={setDetailsTab}
                showCounts={ownMessagesOnly}
              />
              <MediaHistory
                roomId={roomId}
                members={members}
                liveMessages={messages}
              />
            </>
          ) : roomType === "dm" ? (
            <>
              <SheetHeader className="border-b border-desk-border">
                <SheetTitle>Details</SheetTitle>
                <SheetDescription>Direct message</SheetDescription>
              </SheetHeader>
              <DetailsTabs
                value={detailsTab}
                onChange={setDetailsTab}
                showCounts={ownMessagesOnly}
              />
              <ul className="flex-1 overflow-y-auto p-2">
                {members.map((m) => (
                  <li
                    key={m.id}
                    className="flex items-center gap-3 rounded-[10px] px-2.5 py-2.5 hover:bg-desk-hover"
                  >
                    <MemberRow
                      member={m}
                      self={m.id === currentUserId}
                      showWorkStatus={
                        (hasAdminPowers(currentUserRole) ||
                          currentUserRole === "manager") &&
                        (m.role === "assistant" || m.role === "manager")
                      }
                    />
                    {m.id !== currentUserId && (
                      <PersonMuteButton
                        userId={m.id}
                        name={publicDisplayName(m)}
                        className="ml-auto"
                      />
                    )}
                  </li>
                ))}
              </ul>
              <div className="space-y-2 border-t border-desk-border p-2">
                <MuteToggle roomId={roomId} />
                {confirmDeleteDm ? (
                  <div className="rounded-[10px] border border-desk-danger/40 bg-desk-danger-soft p-3">
                    <p className="text-[13px] text-desk-text">
                      Delete this chat for you only? The other person keeps it.
                    </p>
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        disabled={deletingDm}
                        onClick={() => setConfirmDeleteDm(false)}
                        className="h-9 flex-1 rounded-[9px] border border-desk-strong bg-transparent text-[13px] font-semibold text-desk-text hover:bg-desk-hover"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={deletingDm}
                        onClick={() => {
                          void (async () => {
                            setDeletingDm(true);
                            const res = await deleteRoom(roomId);
                            setDeletingDm(false);
                            if (res.error) {
                              setError(res.error);
                              return;
                            }
                            router.push("/rooms");
                          })();
                        }}
                        className="h-9 flex-1 rounded-[9px] bg-desk-danger text-[13px] font-semibold text-white disabled:opacity-50"
                      >
                        {deletingDm ? "Deleting…" : "Delete"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteDm(true)}
                    className="flex h-10 w-full items-center justify-center gap-2 rounded-[9px] text-[13px] font-semibold text-desk-danger-text hover:bg-desk-danger-soft"
                  >
                    <Trash2 className="size-4" />
                    Delete chat
                  </button>
                )}
              </div>
            </>
          ) : (
            <GroupDetails
              roomId={roomId}
              roomName={roomName}
              roomType={roomType}
              agentId={agentId}
              roomAvatarUrl={roomAvatarUrl}
              roomBackgroundUrl={backgroundUrl}
              roomCreatedBy={roomCreatedBy}
              members={members}
              currentUserId={currentUserId}
              currentUserRole={currentUserRole}
              myRoomRole={myRole}
              onRosterChanged={refreshMembers}
              onChatHistoryCleared={() => setMessages([])}
              tabs={<DetailsTabs
                value={detailsTab}
                onChange={setDetailsTab}
                showCounts={ownMessagesOnly}
              />}
            />
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

/* ── Bubbles & attachments ────────────────────────────────────── */

/**
 * Signs the object as soon as the bubble renders. Attachments are opened
 * through a plain <a>: signing inside the click handler leaves the user
 * gesture behind, and mobile Safari then blocks the window silently.
 */
function useSignedUrl(path: string | null, sign: SignFn) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    setFailed(false);
    void sign(path)
      .then((signed) => {
        if (cancelled) return;
        if (signed) setUrl(signed);
        else setFailed(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [path, sign]);

  return { url, failed, setFailed };
}


/** True when `userId` is listed in the message's metadata.mentions. */
function mentionsUser(msg: Message, userId: string): boolean {
  const ids = (msg.metadata as { mentions?: unknown } | null)?.mentions;
  return Array.isArray(ids) && ids.includes(userId);
}

/** Display name of the author of the message `msg` replies to. */
function repliedName(
  msg: Message,
  byId: Map<string, Message>,
  names: Map<string, string>,
): string {
  if (!msg.reply_to) return "Message";
  const target = byId.get(msg.reply_to);
  if (!target) return "Message";
  if (!target.sender_id) return "System";
  return names.get(target.sender_id) ?? "Member";
}

/** One-line preview used in reply bars and reply quotes. */
function messageSnippet(msg: Message): string {
  if (msg.deleted_at) return "Deleted message";
  if (isVoiceMessage(msg)) return "Voice message";
  if (msg.kind === "file") return msg.attachment_name ?? "Attachment";
  const text = msg.body ?? "";
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

/**
 * Message body → React nodes: light formatting (**bold**, *italic*,
 * __underline__, bullet and numbered lists), @mention highlighting and
 * clickable links. The parsing lives in lib/chat/rich-text so this component
 * stays about the chat UI; nothing renders raw HTML.
 */
function renderBody(
  body: string,
  msg: Message,
  mentionMap: Map<string, string[]> | undefined,
  mine: boolean,
): React.ReactNode {
  // Mentions are the literal "@Name" strings of the ids listed in
  // metadata.mentions — either of a member's names — and the renderer
  // matches longest first, so "@Anna Maria" wins over "@Anna".
  const ids = (msg.metadata as { mentions?: unknown } | null)?.mentions;
  const mentionNames =
    mentionMap && Array.isArray(ids)
      ? ids.flatMap((id) =>
          typeof id === "string" ? (mentionMap.get(id) ?? []) : [],
        )
      : [];
  return renderRichText(body, { mentionNames, mine });
}

/** Inline editor swapped in for a bubble while a message is being edited. */
function EditBox({
  initial,
  busy,
  onSave,
  onCancel,
}: {
  initial: string;
  busy: boolean;
  onSave: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const ta = ref.current;
    if (ta) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.style.height = "0px";
      ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
    }
  }, []);

  return (
    <div className="w-72 max-w-full rounded-[14px] border border-desk-accent-border bg-desk-panel px-3 py-2">
      <textarea
        ref={ref}
        value={value}
        rows={1}
        onChange={(e) => {
          setValue(e.target.value);
          const ta = e.target;
          ta.style.height = "0px";
          ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onSave(value);
          }
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        className="max-h-40 w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-desk-text outline-none"
      />
      <div className="mt-1 flex justify-end gap-2 text-[13px]">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-[9px] px-2.5 py-1 text-desk-muted hover:bg-desk-hover hover:text-desk-text"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy || !value.trim()}
          onClick={() => onSave(value)}
          className="rounded-[9px] bg-desk-accent px-3 py-1 font-medium text-desk-on-accent hover:brightness-110 disabled:opacity-40"
        >
          Save
        </button>
      </div>
    </div>
  );
}

type FormEvent = "appointment" | "report";

/** The form a post came from (0023 / 0027), or null for an ordinary one. */
function formEvent(msg: Message): FormEvent | null {
  const ev = (msg.metadata as { event?: string } | null)?.event;
  return ev === "appointment" || ev === "report" ? ev : null;
}

/** `reactions` with this person's `emoji` added or taken away, as
 *  toggle_reaction stores it (0027). */
function toggledReactions(
  current: Record<string, string[]> | null,
  emoji: string,
  userId: string,
): Record<string, string[]> | null {
  const next: Record<string, string[]> = { ...(current ?? {}) };
  const list = next[emoji] ?? [];
  const after = list.includes(userId) ? list.filter((u) => u !== userId) : [...list, userId];
  if (after.length) next[emoji] = after;
  else delete next[emoji];
  return Object.keys(next).length ? next : null;
}

function Bubble({
  msg,
  mine,
  tail,
  sign,
  onMediaLoad,
  repliedMsg = null,
  repliedName: repliedAuthor = "Message",
  mentionsMe = false,
  mentionMap,
  onJumpToReply,
}: {
  msg: Message;
  mine: boolean;
  tail: boolean;
  sign: SignFn;
  onMediaLoad: () => void;
  repliedMsg?: Message | null;
  repliedName?: string;
  mentionsMe?: boolean;
  mentionMap?: Map<string, string[]>;
  onJumpToReply?: () => void;
}) {
  // Soft-deleted messages collapse to a muted tombstone — no body,
  // attachment, or actions (actions are suppressed by the caller).
  if (msg.deleted_at) {
    return (
      <div className="rounded-[14px] border border-desk-border px-3.5 py-2 text-[13px] italic text-desk-muted">
        This message was deleted
      </div>
    );
  }

  const accent = mentionsMe ? "border-l-2 border-desk-accent pl-2" : undefined;

  const replyQuote = msg.reply_to ? (
    <button
      type="button"
      onClick={onJumpToReply}
      className={`mb-1 block w-full truncate rounded-[9px] border-l-2 px-2 py-1 text-left text-[12px] ${
        mine
          ? "border-desk-accent-border bg-desk-panel text-desk-text ring-1 ring-desk-border"
          : "border-desk-accent bg-desk-accent-soft text-desk-secondary"
      }`}
    >
      <span className="font-semibold">{repliedAuthor}</span>
      {" — "}
      {repliedMsg ? messageSnippet(repliedMsg) : "Message"}
    </button>
  ) : null;

  // Outside the colored bubble (voice/media) these must stay readable on
  // the stream; inside text bubbles they keep the bubble contrast.
  const metaOnBubble = (onBubble: boolean) =>
    onBubble
      ? mine
        ? "text-desk-accent-text/80"
        : "text-desk-faint"
      : "text-desk-faint";
  const pinOnBubble = (onBubble: boolean) =>
    onBubble
      ? mine
        ? "text-desk-accent-text"
        : "text-amber-400"
      : "text-amber-400";

  const editedMark = (onBubble: boolean) =>
    msg.edited_at ? (
      <span
        className={`ml-1.5 align-baseline text-[10.5px] ${metaOnBubble(onBubble)}`}
      >
        (edited)
      </span>
    ) : null;

  // Marks a pinned message in the stream itself, so it's identifiable
  // without cross-referencing the banner.
  const pinMarkEl = (onBubble: boolean) =>
    msg.pinned_at ? (
      <span
        className={`ml-1.5 inline-flex items-center gap-0.5 align-baseline text-[10.5px] font-medium ${pinOnBubble(onBubble)}`}
        title="Pinned"
      >
        <Pin className="size-[11px]" />
        Pinned
      </span>
    ) : null;

  const shape = mine
    ? `rounded-[14px] ${tail ? "rounded-tr-[4px]" : ""}`
    : `rounded-[14px] ${tail ? "rounded-tl-[4px]" : ""}`;
  // Desk bubbles: outgoing teal panel, incoming dark panel.
  const surface = mine
    ? "border border-desk-accent-border bg-bubble text-desk-text"
    : "border border-desk-soft bg-bubble-peer text-desk-text";

  // A caption lives in body; show it only when it differs from the
  // filename (a captionless file send stores the filename in body).
  const caption =
    msg.kind === "file" && msg.body && msg.body !== msg.attachment_name
      ? msg.body
      : null;

  if (isVoiceMessage(msg) && msg.attachment_path) {
    return (
      <div className={accent}>
        {replyQuote}
        <VoiceMessageBubble
          msg={msg}
          mine={mine}
          shape={shape}
          surface={surface}
          sign={sign}
        />
        {(msg.edited_at || msg.pinned_at) && (
          <div className="mt-0.5 px-1">
            {editedMark(false)}
            {pinMarkEl(false)}
          </div>
        )}
      </div>
    );
  }

  const attachments = messageAttachments(msg);
  if (attachments.length > 0) {
    const captionBlock = caption ? (
      // A <div>, not a <p>: a body with "- " or "1. " lines renders a real
      // list, and a list inside a <p> is invalid HTML — the browser closes
      // the <p> early and the page no longer matches what React drew.
      <div className="mt-1 select-text whitespace-pre-wrap break-words px-1 text-[14.5px] text-desk-text">
        {renderBody(caption, msg, mentionMap, false)}
        {editedMark(false)}
        {pinMarkEl(false)}
      </div>
    ) : (
      (msg.edited_at || msg.pinned_at) && (
        <div className="mt-0.5 px-1">
          {editedMark(false)}
          {pinMarkEl(false)}
        </div>
      )
    );
    return (
      <div className={accent}>
        {replyQuote}
        <div
          className={
            attachments.length > 1 ? "flex flex-col gap-1" : undefined
          }
        >
          {attachments.map((a, i) => {
            const isLast = i === attachments.length - 1;
            if ((a.mime ?? "").startsWith("image/")) {
              return (
                <AttachmentImage
                  key={a.path}
                  path={a.path}
                  name={a.name}
                  sign={sign}
                  onLoaded={onMediaLoad}
                  tailSide={mine ? "right" : "left"}
                  tail={tail && isLast}
                />
              );
            }
            return (
              <AttachmentFile
                key={a.path}
                path={a.path}
                name={a.name}
                size={a.size}
                mine={mine}
                sign={sign}
                className={`${
                  mine
                    ? `rounded-2xl ${tail && isLast ? "rounded-br-md" : ""}`
                    : `rounded-2xl ${tail && isLast ? "rounded-bl-md" : ""}`
                } ${surface}`}
              />
            );
          })}
        </div>
        {captionBlock}
      </div>
    );
  }

  return (
    <div className={accent}>
      {replyQuote}
      <div className={`px-3.5 py-2 ${shape} ${surface}`}>
        {/* A <div>, not a <p>: see the caption above. */}
        <div className="select-text whitespace-pre-wrap break-words text-[14.5px] leading-relaxed">
          {renderBody(msg.body, msg, mentionMap, mine)}
          {editedMark(true)}
          {pinMarkEl(true)}
        </div>
      </div>
    </div>
  );
}

function AttachmentFile({
  path,
  name,
  size,
  mine,
  sign,
  className,
}: {
  path: string | null;
  name: string;
  size: number | null;
  mine: boolean;
  sign: SignFn;
  className: string;
}) {
  const { url, failed } = useSignedUrl(path, sign);

  const inner = (
    <>
      <span
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${
          mine ? "bg-desk-accent-soft text-desk-accent-text" : "bg-desk-soft text-desk-accent-text"
        }`}
      >
        <FileText className="size-[18px]" />
      </span>
      <span className="min-w-0">
        <span className="block max-w-52 truncate text-[14px] font-medium">
          {name}
        </span>
        <span
          className={`block text-[11.5px] ${
            mine ? "text-desk-accent-text/80" : "text-desk-muted"
          }`}
        >
          {failed ? "Unavailable" : formatBytes(size) || "Attachment"}
        </span>
      </span>
    </>
  );

  const shell = `flex items-center gap-2.5 px-3 py-2.5 text-left ${className}`;

  if (!url) {
    return (
      <div className={`${shell} ${failed ? "" : "opacity-70"}`}>{inner}</div>
    );
  }

  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={shell}>
      {inner}
    </a>
  );
}

function AttachmentImage({
  path,
  name,
  sign,
  onLoaded,
  tailSide,
  tail,
}: {
  path: string;
  name: string;
  sign: SignFn;
  onLoaded: () => void;
  tailSide: "left" | "right";
  tail: boolean;
}) {
  const { url, failed, setFailed } = useSignedUrl(path, sign);
  const [zoomed, setZoomed] = useState(false);

  const shape = `rounded-2xl ${
    tail ? (tailSide === "right" ? "rounded-br-md" : "rounded-bl-md") : ""
  }`;

  if (failed) {
    return (
      <div
        className={`border border-desk-border bg-desk-panel px-3.5 py-2 text-[14px] font-medium text-desk-muted ${shape}`}
      >
        {name} · unavailable
      </div>
    );
  }

  if (!url) {
    return (
      <div
        className={`h-44 w-56 max-w-full animate-pulse bg-desk-soft ${shape}`}
      />
    );
  }

  return (
    <>
      {/* Opens an in-app viewer. It used to be an <a href> to the signed
          URL, which navigated the tab away from the conversation. */}
      <button
        type="button"
        onClick={() => setZoomed(true)}
        className={`block overflow-hidden border border-desk-border bg-desk-panel ${shape}`}
        aria-label={`Open image ${name}`}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- signed
            Supabase URLs are short-lived; next/image can't optimize them */}
        <img
          src={url}
          alt={name}
          loading="lazy"
          onLoad={onLoaded}
          onError={() => setFailed(true)}
          className="max-h-72 w-auto max-w-full object-cover"
        />
      </button>
      {zoomed && (
        <ImageLightbox src={url} name={name} onClose={() => setZoomed(false)} />
      )}
    </>
  );
}

/** Segmented switch at the top of the details sheet: roster vs shared media.
 *  Rendered for DMs and groups alike so both reach media history the same way. */
function DetailsTabs({
  value,
  onChange,
  showCounts = false,
}: {
  value: DetailsTab;
  onChange: (v: DetailsTab) => void;
  /** Counting posts only means something where one post is one record. */
  showCounts?: boolean;
}) {
  const tabs: { key: DetailsTab; label: string }[] = [
    { key: "members", label: "Members" },
    { key: "media", label: "Media" },
    ...(showCounts ? [{ key: "counts" as const, label: "Counts" }] : []),
  ];
  return (
    <div className="flex shrink-0 gap-1 border-b border-desk-border bg-desk-alt p-2">
      {tabs.map((t) => {
        const active = value === t.key;
        return (
          <button
            key={t.key}
            type="button"
            onClick={() => onChange(t.key)}
            aria-pressed={active}
            className={`h-8 flex-1 rounded-[9px] text-[13px] font-semibold transition-colors ${
              active
                ? "bg-desk-panel text-desk-text"
                : "text-desk-muted hover:text-desk-text"
            }`}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}

function MemberRow({
  member,
  self,
  showWorkStatus,
}: {
  member: Pick<RoomMemberView, "id" | "full_name" | "public_name" | "role">;
  self?: boolean;
  showWorkStatus?: boolean;
}) {
  const online = useIsOnline(member.id);
  const name = publicDisplayName(member);
  return (
    <>
      <span className="relative shrink-0">
        <Avatar name={name} size="sm" userId={member.id} />
        <PresenceDot
          online={online}
          className="absolute -bottom-0.5 -right-0.5 ring-2 ring-desk-panel"
        />
      </span>
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-desk-text">
          {name}
          {self && <span className="ml-1.5 text-[12px] text-desk-muted">(you)</span>}
        </p>
        <p className="text-xs capitalize text-desk-muted">
          {member.role}
          {showWorkStatus && (
            <>
              {" · "}
              <AssistantStatusBadge userId={member.id} />
            </>
          )}
        </p>
      </div>
    </>
  );
}
