"use client";

import { Avatar } from "@/components/Avatar";
import { useCall } from "@/components/call/CallProvider";
import { HangUpIcon, PhoneIcon } from "@/components/icons";

/** Manager prompt: approve or deny an agent's request to voice-call an assistant. */
export function CallApprovalOverlay() {
  const { approvalRequest, decideAssistantCall } = useCall();
  if (!approvalRequest) return null;

  return (
    <div className="fixed inset-0 z-[140] flex items-center justify-center bg-ink/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-xs rounded-2xl bg-ink-soft p-8 text-center text-white shadow-lift">
        <div className="relative mx-auto h-24 w-24">
          <span className="absolute inset-0 animate-ping rounded-full bg-amber-400/40 motion-reduce:hidden" />
          <span className="absolute -inset-2 rounded-full border-2 border-amber-400/50" />
          <Avatar
            name={approvalRequest.agentName}
            size="lg"
            userId={approvalRequest.agentUserId}
            className="!h-24 !w-24 !text-2xl relative"
          />
        </div>
        <p className="mt-5 text-2xl font-semibold tracking-tight">
          {approvalRequest.agentName}
        </p>
        <p className="mt-1 text-[13px] text-white/60">
          Wants to voice call {approvalRequest.assistantName}
          {approvalRequest.roomName ? ` · ${approvalRequest.roomName}` : ""}
        </p>
        <p className="mt-3 text-[12px] text-white/45">
          Approve to ring the assistant. Deny to stop the call.
        </p>

        <div className="mt-8 flex items-center justify-center gap-10">
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              onClick={() => void decideAssistantCall(false)}
              className="flex h-14 w-14 items-center justify-center rounded-full bg-red-500 text-white transition-transform hover:scale-105 active:scale-95"
              aria-label="Deny call request"
            >
              <HangUpIcon />
            </button>
            <span className="text-[11px] text-white/50">Deny</span>
          </div>
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              onClick={() => void decideAssistantCall(true)}
              className="flex h-14 w-14 items-center justify-center rounded-full bg-brand-600 text-white transition-transform hover:scale-105 active:scale-95"
              aria-label="Approve call request"
            >
              <PhoneIcon size={24} />
            </button>
            <span className="text-[11px] text-white/50">Approve</span>
          </div>
        </div>
      </div>
    </div>
  );
}
