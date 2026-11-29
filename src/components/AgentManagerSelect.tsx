"use client";

import { useState } from "react";
import { ActionForm } from "@/components/ActionForm";
import { setAgentManagers, type ActionState } from "@/app/actions/admin";
import { Button } from "@/components/ui/Button";

type Manager = { id: string; full_name: string };

/** Admin control to set the managers responsible for an agent. */
export function AgentManagerSelect({
  agentId,
  managers,
  currentManagerIds,
}: {
  agentId: string;
  managers: Manager[];
  currentManagerIds: string[];
}) {
  const [selected, setSelected] = useState<string[]>(currentManagerIds);
  const [note, setNote] = useState<string | null>(null);

  function onResult(state: ActionState) {
    if (state.error) setNote(state.error);
    else if (state.success) setNote(state.success);
  }

  function toggle(id: string) {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
    setNote(null);
  }

  return (
    <ActionForm action={setAgentManagers} className="space-y-3" onResult={onResult}>
      <input type="hidden" name="agent_id" value={agentId} />
      <input type="hidden" name="manager_ids" value={selected.join(",")} />
      <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-line p-2">
        {managers.map((m) => (
          <li key={m.id}>
            <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-ink hover:bg-mist">
              <input
                type="checkbox"
                checked={selected.includes(m.id)}
                onChange={() => toggle(m.id)}
              />
              <span className="flex-1">{m.full_name}</span>
            </label>
          </li>
        ))}
        {managers.length === 0 && (
          <li className="px-2 py-1.5 text-sm text-muted">No managers yet.</li>
        )}
      </ul>
      <Button type="submit" variant="secondary" size="sm">
        Save
      </Button>
      {note && <span className="block text-[12px] text-muted">{note}</span>}
    </ActionForm>
  );
}
