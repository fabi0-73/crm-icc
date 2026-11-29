"use client";

import { useMemo } from "react";
import {
  useAssistantStatuses,
  type AssistantStatusValue,
  formatMinutes,
  statusLabel,
} from "@/components/presence/AssistantStatusProvider";

const OPTIONS: { value: AssistantStatusValue; label: string }[] = [
  { value: "working", label: "Working" },
  { value: "break", label: "Break" },
  { value: "off_work", label: "Off Work" },
];

/** Assistants set their own Working / Break / Off Work status. */
export function AssistantStatusControl({ compact = false }: { compact?: boolean }) {
  const { myStatus, setMyStatus, busy } = useAssistantStatuses();
  const value = myStatus?.status ?? "off_work";

  if (compact) {
    return (
      <select
        aria-label="Your status"
        value={value}
        disabled={busy}
        onChange={(e) => void setMyStatus(e.target.value as AssistantStatusValue)}
        className="max-w-[7.5rem] truncate rounded-md border border-white/15 bg-white/10 px-1.5 py-0.5 text-[11px] text-white outline-none hover:bg-white/15 disabled:opacity-50"
      >
        {OPTIONS.map((o) => (
          <option key={o.value} value={o.value} className="text-ink">
            {o.label}
          </option>
        ))}
      </select>
    );
  }

  return (
    <div className="space-y-2">
      <select
        aria-label="Your status"
        value={value}
        disabled={busy}
        onChange={(e) => void setMyStatus(e.target.value as AssistantStatusValue)}
        className="h-10 w-full rounded-xl border border-line bg-paper px-3 text-[14px] text-ink outline-none focus:border-brand-500 disabled:opacity-50"
      >
        {OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {myStatus && (
        <p className="text-[12px] text-muted">
          Working {formatMinutes(myStatus.working_minutes)} · Break{" "}
          {formatMinutes(myStatus.break_minutes)}
          <span className="text-muted/80"> (today)</span>
        </p>
      )}
    </div>
  );
}

/** Managers/admins: read-only status line for an assistant. */
export function AssistantStatusBadge({ userId }: { userId: string }) {
  const { statuses, canView } = useAssistantStatuses();
  const row = useMemo(() => statuses.get(userId), [statuses, userId]);
  if (!canView || !row) return null;
  return (
    <span className="text-[11px] text-muted">
      {statusLabel(row.status)}
      {" · "}
      W {formatMinutes(row.working_minutes)}
      {" · "}
      B {formatMinutes(row.break_minutes)}
    </span>
  );
}
