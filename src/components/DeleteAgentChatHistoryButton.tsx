"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Trash2 } from "lucide-react";

/**
 * Admin-only control that clears one agent's workspace chat. Asks for
 * confirmation, then calls the delete endpoint and refreshes the view.
 */
export function DeleteAgentChatHistoryButton({
  agentId,
  agentName,
  onCleared,
}: {
  agentId: string;
  agentName?: string;
  /** Clears the open chat's local messages after a successful delete. */
  onCleared?: () => void;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onDelete() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${agentId}/chat-history`, {
        method: "DELETE",
      });
      const body = (await res.json().catch(() => null)) as {
        error?: string;
      } | null;
      if (!res.ok) {
        setError(body?.error || (res.status === 403 ? "Forbidden" : "Could not delete chat history."));
        return;
      }
      setConfirming(false);
      onCleared?.();
      router.refresh();
    } catch {
      setError("Could not delete chat history.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2">
      {error && (
        <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
          {error}
        </p>
      )}
      {confirming ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex-1 text-sm text-ink">
            Delete {agentName ? `“${agentName}”` : "this agent"} chat history?
            Appointments leave the list and export until those messages are
            restored. This can’t be undone.
          </span>
          <button
            type="button"
            onClick={() => {
              setConfirming(false);
              setError(null);
            }}
            className="rounded-md px-3 py-1.5 text-sm text-muted hover:bg-mist"
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void onDelete()}
            disabled={busy}
            className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:opacity-50"
          >
            {busy ? "Deleting…" : "Delete"}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => {
            setConfirming(true);
            setError(null);
          }}
          className="inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
        >
          <Trash2 className="size-4" /> Delete chat history
        </button>
      )}
    </div>
  );
}
