"use client";

import { useEffect, useRef, useState } from "react";
import { Smile } from "lucide-react";
import { ReactionEmojiPicker } from "@/components/ReactionEmojiPicker";

/** Composer emoji button: opens the same full picker used for reactions. */
export function EmojiPicker({
  disabled,
  onPick,
  onBeforeOpen,
}: {
  disabled?: boolean;
  onPick: (emoji: string) => void;
  /** Capture the composer caret before the picker's search input takes focus. */
  onBeforeOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setOpen((v) => {
            if (!v) onBeforeOpen?.();
            return !v;
          });
        }}
        aria-label="Emoji"
        aria-expanded={open}
        aria-haspopup="menu"
        className="glass flex h-11 w-11 items-center justify-center rounded-full text-ink/75 transition-transform active:scale-95 disabled:opacity-40"
      >
        <Smile className="size-[21px]" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-30 mb-2 overflow-hidden rounded-2xl border border-line/80 bg-paper shadow-lg"
        >
          <ReactionEmojiPicker
            onPick={(emoji) => {
              onPick(emoji);
              setOpen(false);
            }}
          />
        </div>
      )}
    </div>
  );
}
