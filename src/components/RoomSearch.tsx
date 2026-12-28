"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, MessageSquareText, Search } from "lucide-react";
import { Modal } from "@/components/Modal";
import { Input } from "@/components/uikit/input";
import { createClient } from "@/lib/supabase/client";
import { publicDisplayName } from "@/lib/display-name";

const DEBOUNCE_MS = 250;
const MAX_RESULTS = 40;

export type RoomSearchHit = {
  id: string;
  kind: "appointment" | "message";
  senderName: string;
  body: string;
  createdAt: string;
};

function formatWhen(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const zone = "Europe/Tirane";
  const day = (value: Date) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(value);
  if (day(d) === day(now)) {
    return d.toLocaleTimeString("en-US", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: zone,
    });
  }
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "2-digit",
    timeZone: zone,
  });
}

/** Excerpt around the first match, so a long post shows the relevant bit. */
function excerpt(
  body: string,
  term: string,
): { before: string; hit: string; after: string } {
  const i = body.toLowerCase().indexOf(term.toLowerCase());
  if (i < 0) return { before: body.slice(0, 120), hit: "", after: "" };
  const start = Math.max(0, i - 40);
  return {
    before: (start > 0 ? "…" : "") + body.slice(start, i),
    hit: body.slice(i, i + term.length),
    after: body.slice(i + term.length, i + term.length + 80),
  };
}

/**
 * Search inside one open group: messages and appointments for that room
 * only, across the full history the member may see (RLS + history cutoff).
 */
export function RoomSearch({
  roomId,
  open,
  onClose,
  onOpenMessage,
}: {
  roomId: string;
  open: boolean;
  onClose: () => void;
  onOpenMessage: (messageId: string) => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [hits, setHits] = useState<RoomSearchHit[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const runId = useRef(0);

  const term = query.trim();

  const search = useCallback(
    async (q: string) => {
      const mine = ++runId.current;
      setBusy(true);
      try {
        const { data, error } = await supabase.rpc("search_visible_messages", {
          p_query: q,
          p_room: roomId,
          p_limit: MAX_RESULTS,
        });
        if (runId.current !== mine) return;
        if (error) {
          setHits([]);
          setSearchError(error.message);
          return;
        }
        setSearchError(null);

        const rows = (data ?? []) as {
          id: string;
          sender_id: string | null;
          body: string;
          created_at: string;
          metadata: { event?: string } | null;
        }[];

        const senderIds = [
          ...new Set(rows.map((r) => r.sender_id).filter(Boolean)),
        ] as string[];
        const sendersRes = senderIds.length
          ? await supabase
              .from("profiles")
              .select("id, full_name, public_name")
              .in("id", senderIds)
          : { data: [] as { id: string; full_name: string; public_name: string | null }[] };
        if (runId.current !== mine) return;

        const nameById = new Map(
          (
            (sendersRes.data ?? []) as {
              id: string;
              full_name: string;
              public_name: string | null;
            }[]
          ).map((p) => [p.id, publicDisplayName(p)]),
        );

        setHits(
          rows.map((r) => ({
            id: r.id,
            kind:
              r.metadata?.event === "appointment" ? "appointment" : "message",
            senderName: r.sender_id
              ? (nameById.get(r.sender_id) ?? "Member")
              : "System",
            body: r.body ?? "",
            createdAt: r.created_at,
          })),
        );
      } finally {
        if (runId.current === mine) setBusy(false);
      }
    },
    [roomId, supabase],
  );

  useEffect(() => {
    if (!open) return;
    if (term.length < 2) {
      setHits([]);
      setSearchError(null);
      setBusy(false);
      return;
    }
    const t = setTimeout(() => void search(term), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [open, term, search]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setHits([]);
      setBusy(false);
    }
  }, [open]);

  function close() {
    onClose();
  }

  function openHit(hit: RoomSearchHit) {
    onClose();
    onOpenMessage(hit.id);
  }

  const nothing = term.length >= 2 && !busy && hits.length === 0;

  return (
    <Modal title="Search this chat" open={open} onClose={close}>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search messages and appointments"
          aria-label="Search this chat"
          autoFocus
          className="h-10 rounded-full border-line/80 bg-paper pl-9 text-[14px]"
        />
      </div>

      <div className="-mx-2 mt-1 max-h-[60vh] overflow-y-auto">
        {term.length < 2 ? (
          <p className="px-3 py-8 text-center text-[13px] text-muted">
            Type at least two characters to search this group.
          </p>
        ) : (
          <>
            {hits.map((hit) => {
              const ex = excerpt(hit.body, term);
              const isAppt = hit.kind === "appointment";
              return (
                <button
                  key={hit.id}
                  type="button"
                  onClick={() => openHit(hit)}
                  className="flex w-full items-start gap-3 rounded-lg px-2 py-2 text-left hover:bg-mist"
                >
                  <span
                    className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                      isAppt
                        ? "bg-brand-50 text-brand-700 dark:bg-brand-900/40 dark:text-brand-300"
                        : "bg-secondary text-muted"
                    }`}
                  >
                    {isAppt ? (
                      <CalendarDays className="size-4" />
                    ) : (
                      <MessageSquareText className="size-4" />
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-[13px] font-medium text-ink">
                        {hit.senderName}
                        <span className="font-normal text-muted">
                          {" "}
                          · {isAppt ? "Appointment" : "Message"}
                        </span>
                      </span>
                      <span className="shrink-0 text-[11px] text-muted">
                        {formatWhen(hit.createdAt)}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate text-[13px] text-muted">
                      {ex.before}
                      <mark className="rounded bg-amber-200/80 px-0.5 text-[#1c1d21] dark:bg-amber-400/30 dark:text-amber-100">
                        {ex.hit}
                      </mark>
                      {ex.after}
                    </span>
                  </span>
                </button>
              );
            })}

            {busy && (
              <p className="px-3 py-4 text-center text-[12px] text-muted">
                Searching…
              </p>
            )}
            {searchError && !busy && (
              <p className="px-3 py-8 text-center text-[13px] text-desk-danger-text">
                {searchError}
              </p>
            )}
            {nothing && !searchError && (
              <p className="px-3 py-8 text-center text-[13px] text-muted">
                Nothing found for “{term}” in this group.
              </p>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
