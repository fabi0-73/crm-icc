"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import {
  EMOJI_CATALOG,
  EMOJI_CATEGORIES,
  QUICK_REACTIONS,
  type EmojiItem,
} from "@/lib/emoji-catalog";

/** Built once — grouping thousands of emoji on every menu open was the lag. */
const CATEGORY_GROUPS: { cat: string; items: EmojiItem[] }[] = (() => {
  const groups: { cat: string; items: EmojiItem[] }[] = [];
  for (let i = 0; i < EMOJI_CATEGORIES.length; i++) {
    const items = EMOJI_CATALOG.filter((e) => e.c === i);
    if (items.length) groups.push({ cat: EMOJI_CATEGORIES[i], items });
  }
  return groups;
})();

/**
 * Full emoji reaction picker with search. Quick row paints first; the full
 * catalog mounts on the next frame so the ⋯ menu opens immediately.
 */
export function ReactionEmojiPicker({
  onPick,
}: {
  onPick: (emoji: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [catalogReady, setCatalogReady] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const q = query.trim().toLowerCase();

  useEffect(() => {
    const id = requestAnimationFrame(() => setCatalogReady(true));
    return () => cancelAnimationFrame(id);
  }, []);

  const filtered = useMemo(() => {
    if (!q || !catalogReady) return null;
    return EMOJI_CATALOG.filter(
      (item) => item.n.includes(q) || item.e.includes(q),
    );
  }, [q, catalogReady]);

  return (
    <div className="flex w-[17.5rem] flex-col">
      <div className="border-b border-line px-2 pb-1.5 pt-1.5">
        <label className="relative block">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search emoji"
            aria-label="Search emoji"
            className="h-8 w-full rounded-lg border border-line bg-mist/50 pl-7 pr-2 text-[12px] text-ink outline-none placeholder:text-muted focus:border-brand-400 focus:bg-paper"
            onKeyDown={(e) => e.stopPropagation()}
            autoFocus
          />
        </label>
        {!q && (
          <div
            className="mt-1.5 grid grid-cols-9 gap-0.5"
            aria-label="Quick reactions"
          >
            {QUICK_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                role="menuitem"
                aria-label={`React ${emoji}`}
                title={emoji}
                onClick={() => onPick(emoji)}
                className="flex h-8 items-center justify-center rounded-lg text-[18px] transition-transform hover:bg-mist active:scale-90"
              >
                {emoji}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="max-h-56 overflow-y-auto overscroll-contain px-1.5 py-1.5">
        {!catalogReady ? (
          <p className="px-2 py-6 text-center text-[12px] text-muted">
            Loading emoji…
          </p>
        ) : filtered ? (
          filtered.length === 0 ? (
            <p className="px-2 py-6 text-center text-[12px] text-muted">
              No emoji match “{query.trim()}”.
            </p>
          ) : (
            <div className="grid grid-cols-8 gap-0.5">
              {filtered.map((item) => (
                <button
                  key={`${item.e}-${item.n}`}
                  type="button"
                  role="menuitem"
                  title={item.n}
                  aria-label={`React ${item.n}`}
                  onClick={() => onPick(item.e)}
                  className="flex h-8 items-center justify-center rounded-lg text-[18px] transition-transform hover:bg-mist active:scale-90"
                >
                  {item.e}
                </button>
              ))}
            </div>
          )
        ) : (
          CATEGORY_GROUPS.map((group) => (
            <div key={group.cat} className="mb-2">
              <p className="sticky top-0 z-[1] bg-paper px-1 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted">
                {group.cat}
              </p>
              <div className="grid grid-cols-8 gap-0.5">
                {group.items.map((item) => (
                  <button
                    key={`${item.e}-${item.n}`}
                    type="button"
                    role="menuitem"
                    title={item.n}
                    aria-label={`React ${item.n}`}
                    onClick={() => onPick(item.e)}
                    className="flex h-8 items-center justify-center rounded-lg text-[18px] transition-transform hover:bg-mist active:scale-90"
                  >
                    {item.e}
                  </button>
                ))}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
