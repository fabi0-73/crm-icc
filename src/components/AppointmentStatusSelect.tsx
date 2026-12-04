"use client";

import { useId, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { Modal } from "@/components/Modal";
import { Label, Textarea } from "@/components/ui/Field";
import { useRooms } from "@/components/rooms/RoomsProvider";

export const APPOINTMENT_STATUSES = [
  "Show No-Sale",
  "Show-Sale",
  "No Show",
  "Rescheduled",
  "Lapsed",
  "Canceled",
  "Do Not Call",
  "Other",
] as const;

/** An agent-group appointment's status, saved on change (set_appointment_status). */
export function AppointmentStatusSelect({
  id,
  initial,
  initialComment = null,
}: {
  id: string;
  initial: string | null;
  initialComment?: string | null;
}) {
  const supabase = useMemo(() => createClient(), []);
  const { refetch: refetchRooms } = useRooms();
  const commentId = useId();
  const [value, setValue] = useState(initial ?? "");
  const [comment, setComment] = useState(
    initial === "Other" ? (initialComment ?? "") : "",
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [askOther, setAskOther] = useState(false);
  const [draft, setDraft] = useState("");

  async function save(next: string, note: string): Promise<boolean> {
    const before = value;
    const beforeNote = comment;
    const nextNote = next === "Other" ? note : "";
    setValue(next);
    setComment(nextNote);
    setSaving(true);
    setError(null);
    const { error: rpcError } = await supabase.rpc("set_appointment_status", {
      p_id: id,
      p_status: next,
      p_comment: next === "Other" ? note : null,
    });
    setSaving(false);
    if (rpcError) {
      setValue(before);
      setComment(beforeNote);
      setError(rpcError.message || "Could not save.");
      return false;
    }
    void refetchRooms();
    return true;
  }

  function change(next: string) {
    if (next === "Other") {
      setDraft("");
      setError(null);
      setAskOther(true);
      return;
    }
    void save(next, "");
  }

  function cancelOther() {
    if (saving) return;
    setAskOther(false);
    setDraft("");
    setError(null);
  }

  async function confirmOther() {
    const note = draft.trim();
    if (!note) {
      setError("Leave a comment explaining the status.");
      return;
    }
    const ok = await save("Other", note);
    if (ok) {
      setAskOther(false);
      setDraft("");
    }
  }

  const shown = askOther ? "Other" : value;

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <select
          aria-label="Status"
          value={shown}
          disabled={saving || askOther}
          onChange={(e) => change(e.target.value)}
          className="h-8 rounded-md border border-line bg-paper px-2 text-[13px] text-ink disabled:opacity-60"
        >
          <option value="">Set status…</option>
          {APPOINTMENT_STATUSES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        {value === "Other" && comment ? (
          <span className="max-w-[16rem] whitespace-pre-wrap break-words text-[12px] leading-snug text-ink">
            {comment}
          </span>
        ) : null}
      </div>
      {error && !askOther && (
        <p className="mt-1 text-[11px] text-red-600">{error}</p>
      )}
      {askOther && (
        <Modal title="Other status" open onClose={cancelOther}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void confirmOther();
            }}
          >
            <Label htmlFor={commentId}>
              Leave a comment explaining the status.
            </Label>
            <Textarea
              id={commentId}
              value={draft}
              maxLength={2000}
              rows={4}
              autoFocus
              disabled={saving}
              onChange={(e) => setDraft(e.target.value)}
            />
            {error && <p className="mt-2 text-[12px] text-red-600">{error}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={cancelOther}
                disabled={saving}
                className="h-10 rounded-full px-4 text-[13px] font-medium text-muted hover:bg-mist hover:text-ink disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || !draft.trim()}
                className="h-10 rounded-full bg-brand-600 px-4 text-[13px] font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
              >
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
