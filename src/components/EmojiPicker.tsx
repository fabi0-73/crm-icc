"use client";

import { useEffect, useRef, useState } from "react";
import { Smile } from "lucide-react";

const EMOJI = [
  "👍", "🙏", "✅", "👌", "🙌", "👏", "💪", "🔥",
  "😀", "😂", "🤣", "😊", "😍", "🥳", "😎", "🤝",
  "😅", "😉", "🤔", "😮", "😢", "😴", "🙄", "😬",
  "📞", "📅", "⏰", "📝", "💬", "📌", "⭐", "🎉",
  "❤️", "💯", "🚀", "⚠️", "❌", "☕", "🍀", "✨",
];

/** Composer "😊" button: a grid of common emoji, inserted at the caret. */
export function EmojiPicker({
  disabled,
  onPick,
}: {
  disabled?: boolean;
  onPick: (emoji: string) => void;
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
        onClick={() => setOpen((v) => !v)}
        aria-label="Emoji"
        aria-expanded={open}
        className="glass flex h-11 w-11 items-center justify-center rounded-full text-ink/75 transition-transform active:scale-95 disabled:opacity-40"
      >
        <Smile className="size-[21px]" />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-30 mb-2 grid w-[17.5rem] grid-cols-8 gap-0.5 rounded-2xl border border-line/80 bg-paper p-1.5 shadow-lg"
        >
          {EMOJI.map((e) => (
            <button
              key={e}
              type="button"
              role="menuitem"
              onMouseDown={(ev) => ev.preventDefault()}
              onClick={() => {
                onPick(e);
                setOpen(false);
              }}
              className="flex h-9 w-9 items-center justify-center rounded-lg text-[20px] transition-transform hover:bg-mist active:scale-90"
            >
              {e}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
