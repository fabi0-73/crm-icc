"use client";

import { useEffect, useMemo, useState } from "react";
import {
  useAssistantStatuses,
  type AssistantStatusValue,
  formatMinutes,
  formatBreakSeconds,
  statusLabel,
} from "@/components/presence/AssistantStatusProvider";
import { Modal } from "@/components/Modal";

const OPTIONS: { value: AssistantStatusValue; label: string }[] = [
  { value: "working", label: "Working" },
  { value: "break", label: "Break" },
  { value: "off_work", label: "Off Work" },
];

/** Short breaks are 5 or 10 only — never 15/20. */
const BREAK_CHOICES = [
  { mins: 5, label: "5 min" },
  { mins: 10, label: "10 min" },
] as const;

/** Total break budget still available today (seconds), or null if unknown. */
function remainingBreakSeconds(breakRules: {
  remaining_break_seconds: number | null;
  break_limit_minutes: number | null;
  break_used_seconds: number;
}): number | null {
  if (breakRules.remaining_break_seconds != null) {
    return Math.max(0, breakRules.remaining_break_seconds);
  }
  if (breakRules.break_limit_minutes != null) {
    return Math.max(
      0,
      breakRules.break_limit_minutes * 60 - (breakRules.break_used_seconds ?? 0),
    );
  }
  return null;
}

function BreakLeftLine({ compact = false }: { compact?: boolean }) {
  const { breakRules } = useAssistantStatuses();
  if (!breakRules || breakRules.main_status === "n_a") return null;
  const secs = remainingBreakSeconds(breakRules);
  if (secs == null) return null;
  const mins = Math.max(0, Math.ceil(secs / 60));
  const total =
    breakRules.break_limit_minutes != null
      ? breakRules.break_limit_minutes
      : breakRules.effective_cap_minutes;
  const label =
    total != null
      ? `${mins} min break left today (of ${total})`
      : `${mins} min break left today`;

  if (compact) {
    return (
      <span
        className="px-0.5 text-[11px] font-semibold tabular-nums text-desk-accent-text"
        title={label}
      >
        {label}
      </span>
    );
  }

  return (
    <p className="text-[13px] font-semibold tabular-nums text-desk-accent-text">
      {label}
    </p>
  );
}

/** Live countdown for the break currently in progress. */
function CurrentBreakCountdown({ compact = false }: { compact?: boolean }) {
  const { breakRules, myStatus } = useAssistantStatuses();
  const [now, setNow] = useState(() => Date.now());

  const onBreak = myStatus?.status === "break";
  const startedAt =
    breakRules?.current_break_started_at ?? myStatus?.status_since ?? null;
  const maxSecs =
    breakRules?.current_break_max_seconds ?? breakRules?.max_break_seconds ?? null;

  useEffect(() => {
    if (!onBreak || !startedAt || maxSecs == null) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [onBreak, startedAt, maxSecs]);

  if (!onBreak || !startedAt || maxSecs == null) return null;

  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return null;

  const elapsed = Math.max(0, Math.floor((now - started) / 1000));
  const left = maxSecs - elapsed;
  const kind = breakRules?.current_break_kind ?? breakRules?.break_kind;
  const label =
    left > 0
      ? `${formatBreakSeconds(left)} left on this break`
      : `Over by ${formatBreakSeconds(-left)} · tap Working when done`;
  const title =
    kind === "main"
      ? `Lunch · planned ${formatBreakSeconds(maxSecs)}`
      : `Planned ${formatBreakSeconds(maxSecs)}`;

  if (compact) {
    return (
      <span
        className={`px-0.5 text-[11px] font-semibold tabular-nums ${
          left > 0 ? "text-desk-accent-text" : "text-desk-danger-text"
        }`}
        title={title}
      >
        {label}
      </span>
    );
  }

  return (
    <p
      className={`text-[13px] font-semibold tabular-nums ${
        left > 0 ? "text-desk-accent-text" : "text-desk-danger-text"
      }`}
      title={title}
    >
      {label}
    </p>
  );
}

function BreakRulesHint({ compact = false }: { compact?: boolean }) {
  const { breakRules, myStatus } = useAssistantStatuses();
  if (!breakRules) return null;

  const lines: string[] = [];
  if (myStatus?.status === "break") {
    // Live countdown is shown separately in CurrentBreakCountdown.
  } else if (breakRules.main_status === "n_a") {
    if (breakRules.message) lines.push(breakRules.message);
  } else if (breakRules.can_break) {
    if (breakRules.break_kind === "main") {
      const left = breakRules.main_window_left_seconds;
      lines.push(
        left != null && left > 0
          ? `30 min lunch ready · ${formatBreakSeconds(left)} left to start`
          : "30 min lunch ready — tap Break",
      );
    } else {
      lines.push("Tap Break · choose 5 or 10 min");
    }
  } else if (breakRules.main_status === "pending" && breakRules.shift_started_at) {
    lines.push(
      (breakRules.work_to_main_seconds ?? 0) > 0
        ? `30 min lunch in ${formatBreakSeconds(breakRules.work_to_main_seconds)}`
        : "30 min lunch after 2 hours of work",
    );
  } else if (breakRules.message) {
    lines.push(breakRules.message);
  }

  if ((breakRules.cooldown_left_seconds ?? 0) > 0) {
    lines.push(`Cooldown ${formatBreakSeconds(breakRules.cooldown_left_seconds)}`);
  }

  if (lines.length === 0) return null;

  if (compact) {
    return (
      <span
        className="max-w-full truncate text-[10px] text-desk-faint"
        title={lines.join(" · ")}
      >
        {lines[0]}
      </span>
    );
  }

  return (
    <div className="space-y-0.5">
      {lines.map((line) => (
        <p key={line} className="text-[12px] leading-snug text-desk-muted">
          {line}
        </p>
      ))}
    </div>
  );
}

/** Assistants and managers set their own Working / Break / Off Work status. */
export function AssistantStatusControl({ compact = false }: { compact?: boolean }) {
  const { myStatus, setMyStatus, busy, canSet, lastError, breakRules } =
    useAssistantStatuses();
  const [pickerOpen, setPickerOpen] = useState(false);
  const value = myStatus?.status ?? "off_work";
  if (!canSet) return null;

  const managerNeedsClock =
    breakRules?.main_status === "n_a" &&
    Boolean(breakRules.message?.toLowerCase().includes("clock in"));
  const needsShortChoice =
    value !== "break" &&
    breakRules?.main_status !== "n_a" &&
    (breakRules?.break_kind === "short" ||
      breakRules?.main_status === "taken" ||
      breakRules?.main_status === "missed" ||
      // If rules are mid-load, still force the 5/10 picker — never send bare "break".
      breakRules == null ||
      (breakRules.can_break === true && breakRules.break_kind !== "main"));
  const breakDisabled =
    busy ||
    managerNeedsClock ||
    (breakRules?.main_status !== "n_a" &&
      value !== "break" &&
      breakRules != null &&
      breakRules.can_break === false);
  const workingDisabled = busy || managerNeedsClock;
  const remain = breakRules?.remaining_break_seconds ?? null;

  function shortDisabled(mins: number): boolean {
    if (busy) return true;
    if (mins !== 5 && mins !== 10) return true;
    if (remain == null) return false;
    return remain < mins * 60;
  }

  async function onBreakClick() {
    if (needsShortChoice) {
      setPickerOpen(true);
      return;
    }
    await setMyStatus("break");
  }

  async function pickMinutes(mins: number) {
    if (mins !== 5 && mins !== 10) return;
    setPickerOpen(false);
    await setMyStatus("break", mins);
  }

  const picker = (
    <Modal
      title="How long is your break?"
      subtitle={
        remain == null
          ? "Choose 5 or 10 minutes. After that time, leftover keeps counting until you tap Working."
          : `${formatBreakSeconds(remain)} break left today. Options you can’t cover are disabled. After your chosen time, leftover keeps counting until you tap Working.`
      }
      open={pickerOpen}
      onClose={() => setPickerOpen(false)}
      tone="dark"
    >
      <div className="space-y-4">
        <div className="grid grid-cols-2 gap-2">
          {BREAK_CHOICES.map(({ mins, label }) => {
            const disabled = shortDisabled(mins);
            return (
              <button
                key={mins}
                type="button"
                disabled={disabled}
                onClick={() => void pickMinutes(mins)}
                className="h-12 rounded-[10px] bg-desk-accent text-[15px] font-semibold text-desk-on-accent transition-[filter] hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-35"
              >
                {label}
              </button>
            );
          })}
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setPickerOpen(false)}
            className="h-10 rounded-[9px] border border-desk-strong bg-transparent px-4 text-[13px] font-medium text-desk-text hover:bg-desk-hover"
          >
            Cancel
          </button>
        </div>
      </div>
    </Modal>
  );

  if (compact) {
    return (
      <div className="flex w-full min-w-0 flex-col gap-1">
        <div
          role="radiogroup"
          aria-label="Your status"
          className="flex w-full rounded-[9px] border border-desk-border bg-desk-input p-[3px]"
        >
          {OPTIONS.map((o) => {
            const active = value === o.value;
            const disabled =
              (o.value === "off_work" ? busy : false) ||
              (o.value === "working" && workingDisabled && !active) ||
              (o.value === "break" && breakDisabled && !active);
            return (
              <button
                key={o.value}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={disabled}
                title={
                  disabled && !active
                    ? breakRules?.message ?? "Not available"
                    : o.value === "break" && needsShortChoice
                      ? "Choose break length"
                      : undefined
                }
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (o.value === "break") {
                    void onBreakClick();
                    return;
                  }
                  void setMyStatus(o.value);
                }}
                className={`min-w-0 flex-1 rounded-[7px] px-1 py-1.5 text-[11px] font-semibold outline-none transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent disabled:opacity-45 ${
                  active
                    ? "bg-desk-accent text-desk-on-accent"
                    : "text-desk-secondary hover:text-desk-text"
                }`}
              >
                {o.label}
              </button>
            );
          })}
        </div>
        {myStatus && (
          <span className="px-0.5 text-[11px] tabular-nums text-desk-muted">
            {formatMinutes(myStatus.working_minutes)} worked
          </span>
        )}
        <CurrentBreakCountdown compact />
        <BreakLeftLine compact />
        <BreakRulesHint compact />
        {lastError && (
          <span
            className="max-w-full text-[10px] leading-snug text-desk-danger-text"
            title={lastError}
          >
            {lastError}
          </span>
        )}
        {picker}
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
          const disabled =
            (o.value === "off_work" ? busy : false) ||
            (o.value === "working" && workingDisabled && !active) ||
            (o.value === "break" && breakDisabled && !active);
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={disabled}
              title={
                disabled && !active
                  ? breakRules?.message ?? "Not available"
                  : o.value === "break" && needsShortChoice
                    ? "Choose break length"
                    : undefined
              }
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (o.value === "break") {
                  void onBreakClick();
                  return;
                }
                void setMyStatus(o.value);
              }}
              className={`h-10 flex-1 rounded-xl border px-3 text-[13px] font-medium outline-none transition-colors disabled:opacity-50 ${
                active
                  ? "border-desk-accent bg-desk-accent-soft text-desk-accent-text dark:border-desk-accent dark:bg-desk-accent-soft dark:text-desk-accent-text"
                  : "border-desk-border bg-desk-panel text-desk-text hover:border-desk-accent-border"
              }`}
            >
              {o.label}
            </button>
          );
        })}
      </div>
      {lastError && (
        <p className="text-sm text-red-700 dark:text-red-400">{lastError}</p>
      )}
      {myStatus && (
        <p className="text-[12px] text-desk-muted">
          Working {formatMinutes(myStatus.working_minutes)} · Break used{" "}
          {formatMinutes(myStatus.break_minutes)}
          <span className="text-desk-faint"> (today)</span>
        </p>
      )}
      <CurrentBreakCountdown />
      <BreakLeftLine />
      <BreakRulesHint />
      {picker}
    </div>
  );
}

/** Managers/admins: read-only status line for an assistant. */
export function AssistantStatusBadge({ userId }: { userId: string }) {
  const { statuses, canView } = useAssistantStatuses();
  const row = useMemo(() => statuses.get(userId), [statuses, userId]);
  if (!canView || !row) return null;
  return (
    <span className="text-[11px] text-desk-muted">
      {statusLabel(row.status)}
      {" · "}
      W {formatMinutes(row.working_minutes)}
      {" · "}
      B {formatMinutes(row.break_minutes)}
    </span>
  );
}
