"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { MonitorUp, Plus, Search, X } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { Modal } from "@/components/Modal";
import { Input } from "@/components/uikit/input";
import { matchesName, publicDisplayName } from "@/lib/display-name";
import { createClient } from "@/lib/supabase/client";
import type { RoomMemberView } from "@/lib/types";

type Listed = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  role: string;
  goal_hours: number;
};

/** ICC Remote chat header: pick who is on the screen-share list. */
export function ScreenShareRosterButton({ members }: { members: RoomMemberView[] }) {
  const supabase = useMemo(() => createClient(), []);
  const [open, setOpen] = useState(false);
  const [listed, setListed] = useState<Listed[] | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const { data, error: loadError } = await supabase.rpc("list_screen_share_roster");
    if (loadError) {
      setError(loadError.message);
      setListed((prev) => prev ?? []);
      return;
    }
    setListed((data ?? []) as Listed[]);
  }, [supabase]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setQuery("");
    void load();
  }, [open, load]);

  async function set(userId: string, on: boolean) {
    setBusy(userId);
    setError(null);
    const { error: saveError } = await supabase.rpc("set_screen_share_roster", {
      p_user: userId,
      p_listed: on,
    });
    if (saveError) setError(saveError.message);
    await load();
    setBusy(null);
  }

  const ids = new Set((listed ?? []).map((l) => l.user_id));
  const shown = (listed ?? []).filter((l) => matchesName(l, query));
  const candidates = members
    .filter(
      (m) =>
        m.is_active !== false &&
        (m.role === "assistant" || m.role === "manager") &&
        !ids.has(m.id) &&
        matchesName(m, query),
    )
    .sort((a, b) => publicDisplayName(a).localeCompare(publicDisplayName(b)));

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex h-10 shrink-0 items-center justify-center gap-1.5 rounded-[9px] border border-desk-accent-border bg-desk-accent-soft px-2.5 text-desk-accent-text hover:brightness-110 sm:text-[13px] sm:font-semibold"
        aria-label="Screen share list"
        title="Screen share list"
      >
        <MonitorUp className="size-5" />
        <span className="hidden sm:inline">Screen share list</span>
      </button>
      <Modal title="Screen share list" open={open} onClose={() => setOpen(false)}>
        <p className="mb-3 text-[13px] text-muted">
          People on this list are expected in the screen share session from their Office
          clock-in until they finish their hours for the day. They stay listed every day
          until removed.
        </p>
        {error && (
          <p className="mb-2 text-[13px] text-desk-danger-text" role="alert">
            {error}
          </p>
        )}
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted" />
          <Input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search people"
            aria-label="Search people"
            className="h-10 rounded-full border-line/80 bg-paper pl-9 text-[14px]"
          />
        </div>
        <div className="mt-2 max-h-[60vh] overflow-y-auto">
          {listed === null ? (
            <p className="py-6 text-center text-[13px] text-muted">Loading…</p>
          ) : (
            <>
              <p className="px-1 pt-2 pb-1 text-[12px] font-medium text-muted">
                On the list ({listed.length})
              </p>
              {shown.length === 0 && (
                <p className="px-1 py-2 text-[13px] text-muted">
                  {listed.length ? "Nobody matches that search." : "Nobody added yet."}
                </p>
              )}
              {shown.map((l) => {
                const name = publicDisplayName(l);
                return (
                  <div key={l.user_id} className="flex items-center gap-3 px-1 py-1.5">
                    <Avatar name={name} size="sm" userId={l.user_id} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-ink">{name}</p>
                      <p className="text-[12px] text-muted">{l.goal_hours}h today</p>
                    </div>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void set(l.user_id, false)}
                      aria-label={`Remove ${name}`}
                      className="flex h-8 items-center gap-1 rounded-md px-2 text-[13px] text-muted hover:bg-mist hover:text-ink disabled:opacity-50"
                    >
                      <X className="size-4" /> Remove
                    </button>
                  </div>
                );
              })}
              {candidates.length > 0 && (
                <p className="px-1 pt-3 pb-1 text-[12px] font-medium text-muted">Add people</p>
              )}
              {candidates.map((m) => {
                const name = publicDisplayName(m);
                return (
                  <div key={m.id} className="flex items-center gap-3 px-1 py-1.5">
                    <Avatar name={name} size="sm" userId={m.id} />
                    <p className="min-w-0 flex-1 truncate text-sm text-ink">{name}</p>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void set(m.id, true)}
                      aria-label={`Add ${name}`}
                      className="flex h-8 items-center gap-1 rounded-md bg-brand-600 px-2.5 text-[13px] font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
                    >
                      <Plus className="size-4" /> Add
                    </button>
                  </div>
                );
              })}
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
