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

/** Assistants and managers set their own Working / Break / Off Work status. */
export function AssistantStatusControl({ compact = false }: { compact?: boolean }) {
  const { myStatus, setMyStatus, busy, canSet, lastError } = useAssistantStatuses();
  const value = myStatus?.status ?? "off_work";
  if (!canSet) return null;

  if (compact) {
    return (
      <div className="flex max-w-full flex-col items-end gap-0.5">
        <div
          role="radiogroup"
          aria-label="Your status"
          className="flex max-w-full flex-wrap justify-end gap-1"
        >
          {OPTIONS.map((o) => {
            const active = value === o.value;
            return (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void setMyStatus(o.value);
                }}
                className={`rounded-md px-1.5 py-0.5 text-[11px] outline-none disabled:opacity-50 ${
                  active
                    ? "bg-white/20 text-white ring-1 ring-white/30"
                    : "text-white/70 hover:bg-white/10 hover:text-white"
                }`}
              >
                {o.label}
              </button>
            );
          })}
        </div>
        {lastError && (
          <span className="max-w-[10rem] truncate text-[10px] text-red-300" title={lastError}>
            Couldn&apos;t save
          </span>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div
        role="radiogroup"
        aria-label="Your status"
        className="flex flex-wrap gap-1.5"
      >
        {OPTIONS.map((o) => {
          const active = value === o.value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={busy}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                void setMyStatus(o.value);
              }}
              className={`h-10 flex-1 rounded-xl border px-3 text-[13px] font-medium outline-none transition-colors disabled:opacity-50 ${
                active
                  ? "border-brand-500 bg-brand-500/10 text-brand-700 dark:text-brand-300"
                  : "border-line bg-paper text-ink hover:border-brand-300"
              }`}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      {lastError && (
        <p className="text-[12px] text-red-600">{lastError}</p>
      )}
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
