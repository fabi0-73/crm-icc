"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";

/**
 * Clock in / out for an agent group. Assistants and managers only.
 * Clock state is per person: clocking out stops an assistant typing in
 * every agent group until they clock in again.
 */
export function AgentGroupClockBar({
  roomId,
  onChange,
}: {
  roomId: string;
  onChange: (clockedIn: boolean) => void;
}) {
  const supabase = useMemo(() => createClient(), []);
  const [clockedIn, setClockedIn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback(
    (next: boolean) => {
      setClockedIn(next);
      onChange(next);
    },
    [onChange],
  );

  useEffect(() => {
    let cancelled = false;
    void supabase.rpc("get_my_staff_clock").then(({ data, error: rpcError }) => {
      if (cancelled || rpcError || typeof data !== "boolean") return;
      apply(data);
    });
    return () => {
      cancelled = true;
    };
  }, [apply, supabase]);

  async function setClock(next: boolean) {
    if (busy) return;
    // Already out: ignore. Already in: still allow Clocking in! so this
    // agent group is added to their current clock-in list.
    if (!next && !clockedIn) return;
    const previous = clockedIn;
    setBusy(true);
    setError(null);
    if (next !== clockedIn) apply(next);
    const { error: rpcError } = await supabase.rpc("set_staff_clock", {
      p_room: roomId,
      p_clocked_in: next,
    });
    setBusy(false);
    if (rpcError) {
      apply(previous);
      setError(rpcError.message || "Could not update clock.");
    }
  }

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-paper px-3 py-1.5">
      <button
        type="button"
        disabled={busy}
        aria-pressed={clockedIn}
        onClick={() => void setClock(true)}
        className={`h-8 rounded-full px-3 text-[12px] font-semibold ${
          clockedIn
            ? "bg-brand-600 text-white"
            : "bg-mist text-ink hover:bg-line"
        }`}
      >
        Clocking in!
      </button>
      <button
        type="button"
        disabled={busy}
        aria-pressed={!clockedIn}
        onClick={() => void setClock(false)}
        className={`h-8 rounded-full px-3 text-[12px] font-semibold ${
          !clockedIn
            ? "bg-ink text-white"
            : "bg-mist text-ink hover:bg-line"
        }`}
      >
        Clocked out!
      </button>
      {error && (
        <span className="text-[12px] text-red-600">{error}</span>
      )}
    </div>
  );
}
