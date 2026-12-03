"use client";

import { useState } from "react";
import { Avatar } from "@/components/Avatar";
import { publicDisplayName } from "@/lib/display-name";
import { Modal } from "@/components/Modal";
import { useCall } from "@/components/call/CallProvider";
import { PhoneIcon, VideoIcon } from "@/components/icons";
import type { Role, RoomType } from "@/lib/types";

type CallMember = {
  id: string;
  full_name: string;
  public_name?: string | null;
  role?: Role;
};

/** Chat-header call button + member picker. Dialing hands off to the
 *  app-level CallProvider, so the call outlives this room's UI. */
export function CallButton({
  roomId,
  roomName,
  currentUserId,
  members,
  roomType,
  currentUserRole,
}: {
  roomId: string;
  roomName: string;
  currentUserId: string;
  members: CallMember[];
  /** Room kind. When omitted, no group restriction is applied (behaves
   *  as before). Only "group"/"agent_workspace" are ever gated. */
  roomType?: RoomType;
  /** The current user's app-wide role, used to gate starting group calls.
   *  When omitted, no restriction is applied. */
  currentUserRole?: Role;
}) {
  const {
    dial,
    requestAssistantCall,
    startGroupCall,
    prepareGroupCall,
    phase,
    signalReady,
    lobby,
  } = useCall();
  const [pickerOpen, setPickerOpen] = useState(false);

  const others = members.filter((m) => m.id !== currentUserId);
  // A non-DM room (group / agent workspace) can start a full-mesh group call.
  const isGroupRoom = roomType !== undefined && roomType !== "dm";
  const secure =
    typeof window === "undefined" ||
    window.isSecureContext ||
    location.hostname === "localhost";
  const busy = phase !== "idle" || Boolean(lobby);

  // In a NON-dm room only admins/managers may START a group call. Agents may
  // still voice-call an assistant (manager approval) from an agent workspace.
  const groupStartRestricted =
    roomType !== undefined &&
    roomType !== "dm" &&
    (currentUserRole === "assistant" || currentUserRole === "agent");
  const agentAssistantVoiceOnly =
    currentUserRole === "agent" && roomType === "agent_workspace";
  const pickerBlocked = groupStartRestricted && !agentAssistantVoiceOnly;
  const restrictionTitle = "Only admins and managers can start group calls";

  async function start(peer: CallMember, video: boolean) {
    if (pickerBlocked) return;
    const peerName = publicDisplayName(peer);

    // Agent → assistant voice calls need manager approval before ringing.
    if (
      agentAssistantVoiceOnly &&
      peer.role === "assistant" &&
      !video
    ) {
      setPickerOpen(false);
      await requestAssistantCall(roomId, roomName, {
        id: peer.id,
        full_name: peerName,
      });
      return;
    }

    if (groupStartRestricted) return;
    setPickerOpen(false);
    await dial(
      roomId,
      roomName,
      { id: peer.id, full_name: peerName },
      video,
    );
  }

  async function startGroup(video: boolean) {
    if (groupStartRestricted) return;
    setPickerOpen(false);
    if (video) {
      prepareGroupCall(
        roomId,
        roomName,
        others.map((m) => m.id),
      );
      return;
    }
    await startGroupCall(
      roomId,
      roomName,
      others.map((m) => m.id),
      video,
    );
  }

  const visibleOthers = agentAssistantVoiceOnly
    ? others.filter((m) => m.role === "assistant")
    : others;

  return (
    <>
      <button
        type="button"
        onClick={() => setPickerOpen(true)}
        disabled={busy || pickerBlocked}
        className="rounded-full p-2 text-muted hover:bg-mist disabled:opacity-40"
        aria-label="Call"
        title={
          pickerBlocked
            ? restrictionTitle
            : busy
              ? "Already on a call"
              : signalReady
                ? "Call"
                : "Connecting…"
        }
      >
        <PhoneIcon />
      </button>

      <Modal title="Call" open={pickerOpen} onClose={() => setPickerOpen(false)}>
        {!secure && (
          <p className="mb-3 rounded-md bg-amber-50 px-3 py-2 text-[13px] text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            Calls need HTTPS — mic and camera are blocked on this address.
          </p>
        )}
        {agentAssistantVoiceOnly && (
          <p className="mb-3 rounded-md bg-mist px-3 py-2 text-[13px] text-muted">
            Voice calls to an assistant need a manager&apos;s approval first.
          </p>
        )}
        {isGroupRoom && others.length > 0 && !groupStartRestricted && (
          <div className="mb-3 rounded-lg bg-mist/60 p-3">
            <p className="text-sm font-semibold text-ink">Start group call</p>
            <p className="mt-0.5 text-xs text-muted">
              Rings everyone in {roomName}. People join as they answer.
            </p>
            <div className="mt-2.5 flex gap-2">
              <button
                type="button"
                disabled={!signalReady || !secure}
                onClick={() => void startGroup(false)}
                className="flex flex-1 items-center justify-center gap-2 rounded-full bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-40"
              >
                <PhoneIcon size={16} /> Voice
              </button>
              <button
                type="button"
                disabled={!signalReady || !secure}
                onClick={() => void startGroup(true)}
                className="flex flex-1 items-center justify-center gap-2 rounded-full bg-ink-soft px-3 py-2 text-sm font-medium text-white hover:bg-ink disabled:opacity-40"
              >
                <VideoIcon size={16} /> Video
              </button>
            </div>
          </div>
        )}
        <p className="text-xs text-muted">
          {agentAssistantVoiceOnly
            ? "Pick an assistant — managers will approve before they ring."
            : isGroupRoom
              ? "Or call one person — they'll ring wherever they are."
              : "They'll ring wherever they are in the app."}
        </p>
        <ul className="-mx-2 mt-2 max-h-[60vh] overflow-y-auto">
          {visibleOthers.map((m) => {
            const name = publicDisplayName(m);
            const assistantVoice =
              agentAssistantVoiceOnly && m.role === "assistant";
            return (
              <li
                key={m.id}
                className="flex items-center gap-3 rounded-md px-2 py-2.5 hover:bg-mist"
              >
                <Avatar name={name} size="sm" userId={m.id} />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">
                  {name}
                </span>
                <button
                  type="button"
                  disabled={!signalReady || !secure}
                  onClick={() => void start(m, false)}
                  className="rounded-full bg-brand-600 p-2.5 text-white hover:bg-brand-700 disabled:opacity-40"
                  aria-label={`Voice call ${name}`}
                  title={
                    assistantVoice
                      ? "Voice (needs manager approval)"
                      : "Voice"
                  }
                >
                  <PhoneIcon size={16} />
                </button>
                {!assistantVoice && (
                  <button
                    type="button"
                    disabled={!signalReady || !secure || groupStartRestricted}
                    onClick={() => void start(m, true)}
                    className="rounded-full bg-ink-soft p-2.5 text-white hover:bg-ink disabled:opacity-40"
                    aria-label={`Video call ${name}`}
                    title="Video"
                  >
                    <VideoIcon size={16} />
                  </button>
                )}
              </li>
            );
          })}
          {visibleOthers.length === 0 && (
            <li className="px-2 py-8 text-center text-sm text-muted">
              {agentAssistantVoiceOnly
                ? "No assistants in this group"
                : "No one else in this room"}
            </li>
          )}
        </ul>
      </Modal>
    </>
  );
}
