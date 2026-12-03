"use client";

/**
 * Manager/Admin/Owner control: allow a clocked-out Assistant to type in
 * this agent group without changing their clock status.
 */

import { useState } from "react";
import { createClient } from "@/lib/supabase/client";

export function AssistantTypingAccessButton({
  roomId,
  userId,
  allowed,
  onChange,
}: {
  roomId: string;
  userId: string;
  allowed: boolean;
  onChange: (next: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    if (busy) return;
    const next = !allowed;
    setBusy(true);
    setError(null);
    onChange(next);
    const { error: rpcError } = await createClient().rpc(
      "set_assistant_typing_access",
      { p_room: roomId, p_user: userId, p_allowed: next },
    );
    setBusy(false);
    if (rpcError) {
      onChange(allowed);
      setError(rpcError.message || "Could not update typing access.");
    }
  }

  return (
    <span className="flex shrink-0 flex-col items-end gap-0.5">
      <button
        type="button"
        disabled={busy}
        onClick={() => void toggle()}
        aria-pressed={allowed}
        title={
          allowed
            ? "Remove typing access while clocked out"
            : "Allow typing while clocked out"
        }
        className={`rounded-md px-2 py-1 text-[12px] font-medium disabled:opacity-50 ${
          allowed
            ? "bg-brand-600 text-white hover:bg-brand-700"
            : "border border-line text-brand-700 hover:bg-brand-50 dark:text-brand-300 dark:hover:bg-brand-900/30"
        }`}
      >
        {allowed ? "Typing on" : "Allow typing"}
      </button>
      {error && (
        <span className="max-w-[9rem] text-right text-[10px] leading-tight text-red-600">
          {error}
        </span>
      )}
    </span>
  );
}
