"use client";

import { useMemo, useState } from "react";
import { Avatar } from "@/components/Avatar";
import {
  formatMinutes,
  useAssistantStatuses,
  type AssistantStatusRow,
} from "@/components/presence/AssistantStatusProvider";
import { publicDisplayName } from "@/lib/display-name";
import { STATUS_EMOJI } from "@/lib/room-emoji";

function sinceMinutes(iso: string): number {
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 0;
  return Math.floor(ms / 60_000);
}

function nameOf(row: AssistantStatusRow): string {
  return publicDisplayName({
    full_name: row.full_name || "Staff",
    public_name: row.public_name,
  });
}

function StatusSection({
  title,
  rows,
  empty,
}: {
  title: string;
  rows: AssistantStatusRow[];
  empty: string;
}) {
  return (
    <div className="space-y-1">
      <p className="px-1 text-[11px] font-semibold uppercase tracking-wide text-white/45">
        {title}
        <span className="ml-1 tabular-nums text-white/30">({rows.length})</span>
      </p>
      {rows.length === 0 ? (
        <p className="px-1 py-1 text-[12px] text-white/35">{empty}</p>
      ) : (
        <ul className="space-y-0.5">
          {rows.map((r) => (
            <li
              key={r.user_id}
              className="flex items-center gap-2 rounded-md px-1 py-1 text-[12.5px] text-white/80"
            >
              <Avatar
                name={nameOf(r)}
                size="sm"
                userId={r.user_id}
                className="!h-6 !w-6 !text-[9px]"
              />
              <span className="min-w-0 flex-1 truncate">{nameOf(r)}</span>
              <span className="shrink-0 tabular-nums text-white/50">
                {formatMinutes(sinceMinutes(r.status_since))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Managers / admins / owners: who is on Break vs Working right now, and for
 * how long (time since they switched into that status).
 */
export function AssistantStatusBoard({ dark = false }: { dark?: boolean }) {
  const { canView, statuses } = useAssistantStatuses();
  const [open, setOpen] = useState(true);

  const { onBreak, working } = useMemo(() => {
    const all = [...statuses.values()];
    return {
      onBreak: all
        .filter((r) => r.status === "break")
        .sort((a, b) => a.status_since.localeCompare(b.status_since)),
      working: all
        .filter((r) => r.status === "working")
        .sort((a, b) => a.status_since.localeCompare(b.status_since)),
    };
  }, [statuses]);

  if (!canView) return null;

  const shell = dark
    ? "mt-3 rounded-lg border border-white/10 bg-white/[0.04] p-2"
    : "mt-3 rounded-xl border border-line bg-paper p-3";

  return (
    <div className={shell}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`flex w-full items-center justify-between gap-2 text-left text-[12px] font-semibold ${
          dark ? "text-white/70" : "text-ink"
        }`}
      >
        <span>Break / Working</span>
        <span className={dark ? "text-white/40" : "text-muted"}>
          {open ? "Hide" : "Show"}
        </span>
      </button>
      {open && (
        <div className="mt-2 space-y-3">
          <StatusSection
            title={`${STATUS_EMOJI.break} On break`}
            rows={onBreak}
            empty="Nobody on break"
          />
          <StatusSection
            title={`${STATUS_EMOJI.working} Working`}
            rows={working}
            empty="Nobody working"
          />
        </div>
      )}
    </div>
  );
}
