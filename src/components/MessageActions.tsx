"use client";

import {
  startTransition,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  CornerUpLeft,
  Eye,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Smile,
  Trash2,
} from "lucide-react";
import { ReactionEmojiPicker } from "@/components/ReactionEmojiPicker";
import { QUICK_REACTIONS } from "@/lib/emoji-catalog";

type ReactionEntry = { emoji: string; names: string[] };

function reactionEntries(
  reactions: Record<string, string[]> | null | undefined,
  names: Map<string, string> | undefined,
  currentUserId: string | undefined,
): ReactionEntry[] {
  if (!reactions) return [];
  const quickIndex = new Map<string, number>(
    QUICK_REACTIONS.map((e, i) => [e, i]),
  );
  return Object.entries(reactions)
    .filter(([, ids]) => ids.length > 0)
    .sort((a, b) => {
      const ai = quickIndex.get(a[0]) ?? 1000;
      const bi = quickIndex.get(b[0]) ?? 1000;
      if (ai !== bi) return ai - bi;
      return a[0].localeCompare(b[0]);
    })
    .map(([emoji, ids]) => ({
      emoji,
      names: ids.map((id) =>
        id === currentUserId ? "You" : (names?.get(id) ?? "Someone"),
      ),
    }));
}

/**
 * The hover/tap "⋯" affordance on a message bubble. On desktop it fades
 * in on hover of the surrounding `.group`; on mobile it is always tappable.
 * Delete asks for confirmation inline rather than through a browser dialog.
 * The menu is portaled to document.body so the transcript overflow cannot
 * clip the emoji picker or action list.
 */
export function MessageActions({
  align,
  canReply,
  canEdit,
  canDelete,
  canPin,
  canReact = false,
  pinned,
  onReact,
  onReply,
  onEdit,
  onDelete,
  onTogglePin,
  onSeenBy,
  reactions,
  reactionNames,
  currentUserId,
}: {
  /** Which side of the bubble the button sits on. */
  align: "left" | "right";
  canReply: boolean;
  canEdit: boolean;
  canDelete: boolean;
  /** Admins and managers only. */
  canPin: boolean;
  /** Offer the emoji row at the top of the menu. */
  canReact?: boolean;
  pinned: boolean;
  onReact?: (emoji: string) => void;
  onReply: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onTogglePin: () => void;
  /** Offer "Seen by" (who has read up to this message). */
  onSeenBy?: () => void;
  /** Emoji → user ids who reacted (same shape as message.reactions). */
  reactions?: Record<string, string[]> | null;
  /** user id → display name for the Who reacted list. */
  reactionNames?: Map<string, string>;
  currentUserId?: string;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [showWhoReacted, setShowWhoReacted] = useState(false);
  /** Full emoji grid mounts one frame later so Reply/Edit appear instantly. */
  const [showFullPicker, setShowFullPicker] = useState(false);
  const whoReacted = reactionEntries(reactions, reactionNames, currentUserId);
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      setShowFullPicker(false);
      setShowWhoReacted(false);
      return;
    }
    const place = () => {
      const btn = rootRef.current;
      const menu = menuRef.current;
      if (!btn) return;
      const br = btn.getBoundingClientRect();
      const mw = canReact ? 17.5 * 16 : 10 * 16;
      const mh = menu?.offsetHeight || (canReact ? 220 : 200);
      const gap = 4;
      let top = br.top - mh - gap;
      if (top < 8) top = Math.min(br.bottom + gap, window.innerHeight - mh - 8);
      let left = align === "right" ? br.right - mw : br.left;
      left = Math.max(8, Math.min(left, window.innerWidth - mw - 8));
      setPos({ top, left });
    };
    place();
    // Re-measure after the menu paints so height is accurate.
    const raf = requestAnimationFrame(() => {
      place();
      if (canReact) setShowFullPicker(true);
    });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, align, canReact, confirming, showFullPicker, showWhoReacted]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
      setConfirming(false);
      setShowWhoReacted(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        setConfirming(false);
        setShowWhoReacted(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (
    !canReply &&
    !canEdit &&
    !canDelete &&
    !canPin &&
    !canReact &&
    !onSeenBy &&
    whoReacted.length === 0
  )
    return null;

  const close = () => {
    setOpen(false);
    setConfirming(false);
    setShowWhoReacted(false);
  };

  const menu =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{
              top: pos?.top ?? 0,
              left: pos?.left ?? 0,
              visibility: pos ? "visible" : "hidden",
              pointerEvents: pos ? "auto" : "none",
            }}
            className={`fixed z-[80] overflow-hidden rounded-xl border border-line/80 bg-paper py-1 shadow-lg ${
              canReact ? "w-[17.5rem]" : "w-40"
            }`}
          >
            {canReact && onReact && (
              <div
                className={
                  canReply || canEdit || canPin || canDelete || onSeenBy
                    ? "mb-1 border-b border-line"
                    : ""
                }
                aria-label="React"
              >
                {showFullPicker ? (
                  <ReactionEmojiPicker
                    onPick={(emoji) => {
                      close();
                      onReact(emoji);
                    }}
                  />
                ) : (
                  <div className="grid grid-cols-9 gap-0.5 px-2 py-1.5">
                    {QUICK_REACTIONS.map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        role="menuitem"
                        aria-label={`React ${emoji}`}
                        title={emoji}
                        onClick={() => {
                          close();
                          onReact(emoji);
                        }}
                        className="flex h-8 items-center justify-center rounded-lg text-[18px] hover:bg-mist active:scale-90"
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {canReply && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onReply();
                }}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] text-ink hover:bg-mist"
              >
                <CornerUpLeft className="size-[16px] text-muted" />
                Reply
              </button>
            )}
            {onSeenBy && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onSeenBy();
                }}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] text-ink hover:bg-mist"
              >
                <Eye className="size-[16px] text-muted" />
                Seen by
              </button>
            )}
            {whoReacted.length > 0 && (
              <button
                type="button"
                role="menuitem"
                aria-expanded={showWhoReacted}
                onClick={() => setShowWhoReacted((v) => !v)}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] text-ink hover:bg-mist"
              >
                <Smile className="size-[16px] text-muted" />
                Who reacted
                <span className="ml-auto text-[12px] tabular-nums text-muted">
                  {whoReacted.reduce((n, r) => n + r.names.length, 0)}
                </span>
              </button>
            )}
            {showWhoReacted && whoReacted.length > 0 && (
              <div
                className="max-h-48 overflow-y-auto border-y border-line bg-mist/40 px-3 py-2"
                role="group"
                aria-label="Who reacted"
              >
                <ul className="space-y-1.5">
                  {whoReacted.map((row) => (
                    <li
                      key={row.emoji}
                      className="flex items-start gap-2 text-[13px] text-ink"
                    >
                      <span className="shrink-0 text-[16px] leading-5">
                        {row.emoji}
                      </span>
                      <span className="min-w-0 break-words text-muted">
                        {row.names.join(", ")}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {canEdit && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onEdit();
                }}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] text-ink hover:bg-mist"
              >
                <Pencil className="size-[16px] text-muted" />
                Edit
              </button>
            )}
            {canPin && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  onTogglePin();
                }}
                className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] text-ink hover:bg-mist"
              >
                {pinned ? (
                  <>
                    <PinOff className="size-[16px] text-muted" />
                    Unpin
                  </>
                ) : (
                  <>
                    <Pin className="size-[16px] text-muted" />
                    Pin
                  </>
                )}
              </button>
            )}
            {canDelete &&
              (confirming ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    close();
                    onDelete();
                  }}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                >
                  <Trash2 className="size-[16px]" />
                  Delete for sure?
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => setConfirming(true)}
                  className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                >
                  <Trash2 className="size-[16px]" />
                  Delete
                </button>
              ))}
          </div>,
          document.body,
        )
      : null;

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() =>
          startTransition(() => {
            setOpen((v) => !v);
            setConfirming(false);
            setShowWhoReacted(false);
          })
        }
        aria-label="Message actions"
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex h-7 w-7 items-center justify-center rounded-full text-muted opacity-100 hover:bg-mist active:bg-mist sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100 aria-expanded:opacity-100"
      >
        <MoreHorizontal className="size-[18px]" />
      </button>
      {menu}
    </div>
  );
}
