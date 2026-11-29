"use client";

import { useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";

export const APPOINTMENT_STATUSES = [
  "Show No-Sale",
  "Show-Sale",
  "No Show",
  "Rescheduled",
  "Lapsed",
  "Canceled",
  "Do Not Call",
] as const;

/** An agent-group appointment's status, saved on change (set_appointment_status, 0034). */
export function AppointmentStatusSelect({
  id,
  initial,
}: {
  id: string;
  initial: string | null;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [value, setValue] = useState(initial ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(next: string) {
    const before = value;
    setValue(next);
    setSaving(true);
    setError(null);
    const { error: rpcError } = await supabase.rpc("set_appointment_status", {
      p_id: id,
      p_status: next,
    });
    setSaving(false);
    if (rpcError) {
      setValue(before);
      setError(rpcError.message || "Could not save.");
    }
  }

  return (
    <div>
      <select
        aria-label="Status"
        value={value}
        disabled={saving}
        onChange={(e) => void change(e.target.value)}
        className="h-8 rounded-md border border-line bg-paper px-2 text-[13px] text-ink disabled:opacity-60"
      >
        <option value="">Set status…</option>
        {APPOINTMENT_STATUSES.map((s) => (
          <option key={s} value={s}>
            {s}
          </option>
        ))}
      </select>
      {error && <p className="mt-1 text-[11px] text-red-600">{error}</p>}
    </div>
  );
}
