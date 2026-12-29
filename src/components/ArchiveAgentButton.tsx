"use client";

import { ActionForm } from "@/components/ActionForm";
import { archiveAgent, unarchiveAgent } from "@/app/actions/agents";

export function ArchiveAgentButton({
  agentId,
  name,
}: {
  agentId: string;
  name: string;
}) {
  return (
    <ActionForm action={archiveAgent} className="shrink-0">
      <input type="hidden" name="agent_id" value={agentId} />
      <button
        type="submit"
        onClick={(e) => {
          if (
            !window.confirm(
              `Archive ${name}? They lose access and their workspace is closed.`,
            )
          ) {
            e.preventDefault();
          }
        }}
        className="inline-flex h-8 items-center rounded-md border border-red-200 px-2.5 text-[13px] font-medium text-red-700 hover:bg-red-50 dark:border-red-900/50 dark:text-red-300 dark:hover:bg-red-950/40"
      >
        Archive
      </button>
    </ActionForm>
  );
}

export function UnarchiveAgentButton({
  agentId,
  name,
}: {
  agentId: string;
  name: string;
}) {
  return (
    <ActionForm action={unarchiveAgent} className="shrink-0">
      <input type="hidden" name="agent_id" value={agentId} />
      <button
        type="submit"
        onClick={(e) => {
          if (
            !window.confirm(
              `Restore ${name}? Managers get the chat back, including the history.`,
            )
          ) {
            e.preventDefault();
          }
        }}
        className="inline-flex h-8 items-center rounded-md border border-desk-border px-2.5 text-[13px] font-medium text-desk-text hover:bg-desk-soft"
      >
        Restore
      </button>
    </ActionForm>
  );
}
