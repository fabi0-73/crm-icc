"use client";

import { useEffect } from "react";
import { Eye, X } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { publicDisplayName } from "@/lib/display-name";
import type { Message, RoomMemberView } from "@/lib/types";

const ROLE_LABEL: Record<RoomMemberView["role"], string> = {
  admin: "Admin",
  manager: "Manager",
  assistant: "Assistant",
  agent: "Agent",
  under_agent: "Under agent",
  leader: "Leader",
  owner: "Owner",
};

/**
 * Who has seen one message: every member (people and agents) whose
 * last_read_at in this room is at or after the message, minus its sender.
 * In a drop box only admins and managers can read others' posts, so only
 * they are listed.
 */
export function SeenByDialog({
  message,
  members,
  ownMessagesOnly = false,
  onClose,
}: {
  message: Message;
  members: RoomMemberView[];
  ownMessagesOnly?: boolean;
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const sentAt = Date.parse(message.created_at);
  const readers = members.filter(
    (m) =>
      m.id !== message.sender_id &&
      (!ownMessagesOnly || m.role === "admin" || m.role === "owner" || m.role === "manager"),
  );
  const seen = readers
    .filter((m) => m.last_read_at && Date.parse(m.last_read_at) >= sentAt)
    .sort((a, b) => Date.parse(a.last_read_at!) - Date.parse(b.last_read_at!));
  const notSeen = readers.filter((m) => !seen.includes(m));

  const row = (m: RoomMemberView) => (
    <li key={m.id} className="flex items-center gap-2.5 px-1 py-1.5">
      <Avatar name={publicDisplayName(m)} size="sm" userId={m.id} />
      <span className="min-w-0 flex-1 truncate text-[14px] text-ink">
        {publicDisplayName(m)}
      </span>
      <span className="shrink-0 text-[12px] text-muted">{ROLE_LABEL[m.role]}</span>
    </li>
  );

  return (
    <div
      className="fixed inset-0 z-[110] flex items-end justify-center bg-ink/60 sm:items-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="seen-by-title"
        className="max-h-[80dvh] w-full max-w-sm overflow-y-auto rounded-t-2xl bg-paper p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-lift sm:rounded-2xl"
      >
        <div className="mb-3 flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-full bg-brand-50 text-brand-700 dark:bg-brand-950 dark:text-brand-300">
            <Eye className="size-[18px]" />
          </span>
          <h2 id="seen-by-title" className="flex-1 text-[17px] font-semibold text-ink">
            Seen by
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex size-8 items-center justify-center rounded-full text-muted hover:bg-mist hover:text-ink"
          >
            <X className="size-[18px]" />
          </button>
        </div>
        {seen.length > 0 ? (
          <ul>{seen.map(row)}</ul>
        ) : (
          <p className="py-2 text-[13px] text-muted">No one has seen it yet.</p>
        )}
        {notSeen.length > 0 && (
          <>
            <p className="mt-4 mb-1 text-[12px] font-medium text-muted">Not seen yet</p>
            <ul className="opacity-70">{notSeen.map(row)}</ul>
          </>
        )}
      </div>
    </div>
  );
}
