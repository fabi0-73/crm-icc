"use client";

import { Avatar } from "@/components/Avatar";
import { publicDisplayName } from "@/lib/display-name";
import type { RoomMemberView } from "@/lib/types";

const MAX_FACES = 5;

/**
 * Tiny face pile under a message: who has already read past it.
 * Tap opens the full Seen by dialog.
 */
export function SeenByAvatars({
  readers,
  mine,
  onOpen,
}: {
  readers: RoomMemberView[];
  mine?: boolean;
  onOpen: () => void;
}) {
  if (readers.length === 0) return null;

  const shown = readers.slice(0, MAX_FACES);
  const extra = readers.length - shown.length;
  const label =
    readers.length === 1
      ? `Seen by ${publicDisplayName(readers[0])}`
      : `Seen by ${readers.length} people`;

  return (
    <button
      type="button"
      onClick={onOpen}
      title={label}
      aria-label={label}
      className={`mt-1 flex items-center ${mine ? "justify-end" : "justify-start"}`}
    >
      <span className="inline-flex items-center rounded-full bg-paper/80 py-0.5 pl-0.5 pr-1.5 ring-1 ring-line/70">
        <span className="flex items-center">
          {shown.map((m, i) => (
            <span
              key={m.id}
              className="relative"
              style={{ marginLeft: i === 0 ? 0 : -6, zIndex: shown.length - i }}
            >
              <Avatar
                name={publicDisplayName(m)}
                size="sm"
                userId={m.id}
                className="!h-4 !w-4 !text-[7px] ring-1 ring-paper"
              />
            </span>
          ))}
        </span>
        {extra > 0 && (
          <span className="ml-1 text-[10px] font-semibold tabular-nums text-muted">
            +{extra}
          </span>
        )}
      </span>
    </button>
  );
}
