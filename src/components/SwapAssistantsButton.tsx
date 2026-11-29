"use client";

import { useState } from "react";
import { Modal, useModal } from "@/components/Modal";
import { ActionForm } from "@/components/ActionForm";
import { swapAssistants } from "@/app/actions/agents";
import { HISTORY_PRESET_OPTIONS } from "@/lib/history-presets";
import { Button } from "@/components/ui/Button";
import { Input, Label, Select, Textarea } from "@/components/ui/Field";

type Person = { id: string; full_name: string; label?: string };
type Kind = "assistant" | "under_agent" | "leader";

export function SwapAssistantsButton({
  agentId,
  assigned,
  available,
  kind = "assistant",
}: {
  agentId: string;
  assigned: Person[];
  available: Person[];
  kind?: Kind;
}) {
  const { open, openModal, closeModal } = useModal();
  const [removeIds, setRemoveIds] = useState<string[]>([]);
  const [addId, setAddId] = useState("");
  const [groupName, setGroupName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const limited = kind === "under_agent" || kind === "leader";
  const noun =
    kind === "under_agent" ? "under agent" : kind === "leader" ? "leader" : "assistant";
  const title =
    kind === "under_agent"
      ? "Assign under agent"
      : kind === "leader"
        ? "Assign leader"
        : "Swap assistants";
  const buttonLabel =
    kind === "under_agent"
      ? "Assign under agent"
      : kind === "leader"
        ? "Assign leader"
        : "Swap assistants";

  function toggleRemove(id: string) {
    setRemoveIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  function choose(id: string) {
    setAddId(id);
    setNameTouched(false);
    setGroupName(available.find((a) => a.id === id)?.full_name ?? "");
  }

  return (
    <>
      <Button size="sm" type="button" onClick={openModal}>
        {buttonLabel}
      </Button>
      <Modal title={title} open={open} onClose={closeModal}>
        <ActionForm
          action={swapAssistants}
          className="space-y-4"
          onResult={(s) => {
            if (s.success) {
              setRemoveIds([]);
              setAddId("");
              setGroupName("");
              setNameTouched(false);
            }
          }}
        >
          <input type="hidden" name="agent_id" value={agentId} />
          <input type="hidden" name="remove_ids" value={removeIds.join(",")} />
          <input type="hidden" name="add_user_id" value={addId} />
          {!limited && (
            <input
              type="hidden"
              name="group_name"
              value={nameTouched ? groupName : ""}
            />
          )}

          {assigned.length > 0 && (
            <div>
              <p className="mb-1.5 text-[13px] font-medium text-ink">Remove</p>
              <ul className="space-y-1 rounded-md border border-line p-2">
                {assigned.map((a) => (
                  <li key={a.id}>
                    <label className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm cursor-pointer hover:bg-mist">
                      <input
                        type="checkbox"
                        checked={removeIds.includes(a.id)}
                        onChange={() => toggleRemove(a.id)}
                      />
                      {a.label ?? a.full_name}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div>
            <Label htmlFor={`${kind}-add`}>Add {noun}</Label>
            <Select
              id={`${kind}-add`}
              value={addId}
              onChange={(e) => choose(e.target.value)}
            >
              <option value="">— none —</option>
              {available.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label ?? a.full_name}
                </option>
              ))}
            </Select>
          </div>

          {!limited && addId && (
            <div>
              <Label htmlFor={`${kind}-name`}>Name in this group</Label>
              <Input
                id={`${kind}-name`}
                value={groupName}
                maxLength={80}
                onChange={(e) => {
                  setNameTouched(true);
                  setGroupName(e.target.value);
                }}
              />
              <p className="mt-1 text-xs text-muted">
                This name is used in the group and on the appointments they booked here.
              </p>
            </div>
          )}

          <div>
            <Label htmlFor={`${kind}-history`}>
              History access for the new {noun}
            </Label>
            <Select id={`${kind}-history`} name="history_preset" defaultValue="none">
              {HISTORY_PRESET_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <Label htmlFor={`${kind}-reason`}>
              Reason (audit only — never shown in chat)
            </Label>
            <Textarea
              id={`${kind}-reason`}
              name="reason"
              rows={2}
              placeholder="Optional"
            />
          </div>

          <Button type="submit" className="w-full">
            {limited ? "Save assignment" : "Apply swap"}
          </Button>
        </ActionForm>
      </Modal>
    </>
  );
}
