"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  LogOut,
  Settings,
  ShieldCheck,
  Trash2,
  UserMinus,
  UserPlus,
} from "lucide-react";
import {
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/uikit/sheet";
import { Modal, useModal } from "@/components/Modal";
import { Avatar } from "@/components/Avatar";
import { publicDisplayName } from "@/lib/display-name";
import { hasAdminPowers } from "@/lib/roles";
import { MuteToggle, PersonMuteButton } from "@/components/MuteToggle";
import { PresenceDot } from "@/components/PresenceDot";
import { AssistantStatusBadge } from "@/components/AssistantStatusControl";
import { useIsOnline } from "@/components/presence/PresenceProvider";
import { Button } from "@/components/ui/Button";
import { Input, Label } from "@/components/ui/Field";
import { createClient } from "@/lib/supabase/client";
import { openDm } from "@/app/actions/rooms";
import { uploadGroupAvatar, uploadGroupBackground } from "@/lib/avatars";
import {
  addRoomMember,
  deleteRoom,
  leaveRoom,
  removeRoomMember,
  renameRoom,
  setRoomAvatar,
  setRoomBackground,
  setRoomMemberRole,
} from "@/app/actions/rooms";
import { DeleteAgentChatHistoryButton } from "@/components/DeleteAgentChatHistoryButton";
import { AssistantTypingAccessButton } from "@/components/AssistantTypingAccessButton";
import { ensureRealtimeAuth } from "@/lib/supabase/realtime";
import type { Profile, RoomMemberRole, RoomMemberView, RoomType } from "@/lib/types";

type Candidate = Pick<Profile, "id" | "full_name" | "public_name" | "role">;

export function GroupDetails({
  roomId,
  roomName,
  roomType,
  agentId = null,
  roomAvatarUrl,
  roomBackgroundUrl = null,
  roomCreatedBy,
  members,
  currentUserId,
  currentUserRole,
  myRoomRole,
  onRosterChanged,
  onChatHistoryCleared,
  tabs,
}: {
  roomId: string;
  roomName: string;
  roomType: RoomType;
  agentId?: string | null;
  roomAvatarUrl: string | null;
  roomBackgroundUrl?: string | null;
  roomCreatedBy?: string | null;
  members: RoomMemberView[];
  currentUserId: string;
  currentUserRole: Profile["role"];
  myRoomRole: RoomMemberRole;
  onRosterChanged: () => Promise<void>;
  onChatHistoryCleared?: () => void;
  /** Optional switcher rendered under the header (Members / Media). */
  tabs?: React.ReactNode;
}) {
  const router = useRouter();
  const isGroup = roomType === "group";
  const appManager = hasAdminPowers(currentUserRole) || currentUserRole === "manager";
  // Group admins run the room; app admins/managers can run any group.
  // Adding members, leaving, removing, renaming, roles, avatar — all
  // group-admin / app-manager actions. A plain assistant member sees none
  // of them (they're placed and removed by an admin).
  const canManage = isGroup && (myRoomRole === "admin" || appManager);
  const canAdd = canManage;
  // The wallpaper is deliberately narrower than canManage: this group's
  // own admins and the Admin role only — not every manager. Mirrors the
  // rule inside set_room_background.
  const canSetBackground =
    isGroup && (myRoomRole === "admin" || hasAdminPowers(currentUserRole));
  // Deletion: app admin/owner removes ANY group; anyone else only a group
  // they created. Mirrors delete_room.
  const canDelete =
    isGroup &&
    (hasAdminPowers(currentUserRole) ||
      currentUserRole === "owner" ||
      roomCreatedBy === currentUserId);
  // Anyone in the group may leave (after accepting an invite).
  const canLeave = isGroup;
  // Group and agent group names: the Admin role only (rename_room, 0034).
  const canRename = hasAdminPowers(currentUserRole);
  const showSettings = canManage || (roomType === "agent_workspace" && canRename);
  // Each agent group's name for its assistants: admins only (0034).
  const canSetAlias = roomType === "agent_workspace" && hasAdminPowers(currentUserRole);

  const addModal = useModal();
  const settingsModal = useModal();
  const [aliasFor, setAliasFor] = useState<RoomMemberView | null>(null);
  const [msgBusy, setMsgBusy] = useState<string | null>(null);
  /** Assistants in this agent group who may type while clocked out. */
  const [typingAccess, setTypingAccess] = useState<Set<string>>(() => new Set());
  const canGrantTyping =
    roomType === "agent_workspace" && appManager;

  async function messageMember(m: RoomMemberView) {
    if (msgBusy) return;
    setMsgBusy(m.id);
    setError(null);
    const res = await openDm(m.id);
    setMsgBusy(null);
    if (res.error || !res.roomId) {
      setError(res.error ?? "Could not open the chat.");
      return;
    }
    router.push(`/rooms/${res.roomId}`);
  }

  useEffect(() => {
    if (!canGrantTyping) {
      setTypingAccess(new Set());
      return;
    }
    const supabase = createClient();
    let cancelled = false;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    void (async () => {
      const { data } = await supabase.rpc("list_room_typing_access", {
        p_room: roomId,
      });
      if (cancelled) return;
      setTypingAccess(
        new Set(
          ((data ?? []) as { user_id: string }[]).map((row) => row.user_id),
        ),
      );

      await ensureRealtimeAuth(supabase);
      if (cancelled) return;
      channel = supabase
        .channel(`typing-access-${roomId}`)
        .on(
          "postgres_changes",
          {
            event: "*",
            schema: "public",
            table: "assistant_typing_access",
            filter: `room_id=eq.${roomId}`,
          },
          (payload) => {
            const row = (payload.new ?? payload.old) as {
              user_id?: string;
            } | null;
            const userId = row?.user_id;
            if (!userId) return;
            setTypingAccess((prev) => {
              const next = new Set(prev);
              if (payload.eventType === "DELETE") next.delete(userId);
              else next.add(userId);
              return next;
            });
          },
        )
        .subscribe();
    })();

    return () => {
      cancelled = true;
      if (channel) void supabase.removeChannel(channel);
    };
  }, [canGrantTyping, roomId]);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function run(key: string, fn: () => Promise<{ error?: string } | void>) {
    setBusy(key);
    setError(null);
    try {
      const res = await fn();
      if (res && "error" in res && res.error) {
        setError(res.error);
        return false;
      }
      await onRosterChanged();
      return true;
    } catch {
      setError("Something went wrong. Try again.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  function fd(pairs: Record<string, string>) {
    const f = new FormData();
    for (const [k, v] of Object.entries(pairs)) f.set(k, v);
    return f;
  }

  async function onRemove(userId: string) {
    await run(`remove:${userId}`, () =>
      removeRoomMember({}, fd({ room_id: roomId, user_id: userId })),
    );
  }
  async function onSetRole(userId: string, role: RoomMemberRole) {
    await run(`role:${userId}`, () =>
      setRoomMemberRole({}, fd({ room_id: roomId, user_id: userId, role })),
    );
  }
  async function onLeave() {
    const ok = await run("leave", () =>
      leaveRoom({}, fd({ room_id: roomId })),
    );
    if (ok) router.push("/rooms");
  }
  async function onDelete() {
    setBusy("delete");
    setError(null);
    try {
      const res = await deleteRoom(roomId);
      if (res.error) {
        setError(res.error);
        return;
      }
      router.push("/rooms");
    } catch {
      setError("Something went wrong. Try again.");
    } finally {
      setBusy(null);
    }
  }
  const admins = members.filter((m) => m.room_role === "admin").length;

  return (
    <>
      <SheetHeader className="border-b border-desk-border">
        <SheetTitle>Details</SheetTitle>
        <SheetDescription>
          {members.length} {members.length === 1 ? "member" : "members"}
        </SheetDescription>
      </SheetHeader>
      {tabs}

      <div className="flex min-h-0 flex-1 flex-col">
        {/* Group identity */}
        <div className="flex items-center gap-3 border-b border-desk-border px-4 py-4">
          {roomAvatarUrl ? (
            <Avatar name={roomName} size="lg" src={roomAvatarUrl} />
          ) : (
            <Avatar name={roomName} size="lg" />
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate text-[15px] font-semibold text-desk-text">
              {roomName}
            </p>
            <p className="text-[12px] text-desk-muted">
              {isGroup ? "Group chat" : "Agent workspace"}
            </p>
          </div>
          {showSettings && (
            <button
              type="button"
              onClick={settingsModal.openModal}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-desk-muted hover:bg-desk-hover hover:text-desk-text"
              aria-label="Group settings"
              title="Group settings"
            >
              <Settings className="size-5" />
            </button>
          )}
        </div>

        {/* Per-conversation mute (server-side: every device, and push) */}
        <div className="border-b border-desk-border px-2 py-2">
          <MuteToggle roomId={roomId} />
        </div>

        {error && (
          <p className="mx-4 mt-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </p>
        )}

        {canAdd && (
          <div className="px-4 pt-3">
            <button
              type="button"
              onClick={addModal.openModal}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-desk-border bg-desk-panel px-3 py-2 text-sm font-medium text-desk-text hover:bg-desk-hover"
            >
              <UserPlus className="size-4" /> Invite members
            </button>
          </div>
        )}

        <ul className="min-h-0 flex-1 overflow-y-auto p-2">
          {members.map((m) => (
            <MemberItem
              key={m.id}
              member={m}
              self={m.id === currentUserId}
              canManage={canManage}
              onlyAdmin={m.room_role === "admin" && admins === 1}
              showWorkStatus={
                appManager && (m.role === "assistant" || m.role === "manager")
              }
              busy={busy}
              onRemove={() => onRemove(m.id)}
              onSetRole={(role) => onSetRole(m.id, role)}
              onSetAlias={
                canSetAlias && (m.role === "assistant" || m.role === "manager") ? () => setAliasFor(m) : undefined
              }
              onMessage={
                m.id !== currentUserId &&
                ((currentUserRole === "under_agent" && m.role === "agent") ||
                  (currentUserRole === "agent" && m.role === "under_agent"))
                  ? () => void messageMember(m)
                  : undefined
              }
              typingAllowed={
                canGrantTyping && m.role === "assistant"
                  ? typingAccess.has(m.id)
                  : undefined
              }
              onTypingAllowedChange={
                canGrantTyping && m.role === "assistant"
                  ? (next) => {
                      setTypingAccess((prev) => {
                        const copy = new Set(prev);
                        if (next) copy.add(m.id);
                        else copy.delete(m.id);
                        return copy;
                      });
                    }
                  : undefined
              }
              roomId={roomId}
            />
          ))}
        </ul>

        {canLeave && (
          <div className="border-t border-desk-border p-3">
            {confirmLeave ? (
              <div className="flex flex-col gap-2">
                <span className="text-sm text-desk-text">Leave this group?</span>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmLeave(false)}
                    className="rounded-md px-3 py-1.5 text-sm text-desk-muted hover:bg-desk-hover"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={onLeave}
                    disabled={busy === "leave"}
                    className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:opacity-50"
                  >
                    {busy === "leave" ? "Leaving…" : "Leave"}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmLeave(true)}
                className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
              >
                <LogOut className="size-4" /> Leave group
              </button>
            )}
          </div>
        )}

        {canDelete && (
          <div className="border-t border-desk-border p-3">
            {confirmDelete ? (
              <div className="flex flex-col gap-2">
                <span className="text-sm text-desk-text">
                  Delete this group for everyone? This can’t be undone.
                </span>
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-md px-3 py-1.5 text-sm text-desk-muted hover:bg-desk-hover"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={onDelete}
                    disabled={busy === "delete"}
                    className="rounded-md bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:brightness-110 disabled:opacity-50"
                  >
                    {busy === "delete" ? "Deleting…" : "Delete"}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
              >
                <Trash2 className="size-4" /> Delete group
              </button>
            )}
          </div>
        )}

        {roomType === "agent_workspace" &&
          currentUserRole === "admin" &&
          agentId && (
            <div className="border-t border-desk-border p-3">
              <DeleteAgentChatHistoryButton
                agentId={agentId}
                agentName={roomName}
                onCleared={onChatHistoryCleared}
              />
            </div>
          )}
      </div>

      {canAdd && addModal.open && (
        <AddMembersModal
          roomId={roomId}
          existingIds={members.map((m) => m.id)}
          onClose={addModal.closeModal}
          onAdded={onRosterChanged}
        />
      )}

      {showSettings && settingsModal.open && (
        <GroupSettingsModal
          roomId={roomId}
          initialName={roomName}
          initialAvatar={roomAvatarUrl}
          initialBackground={roomBackgroundUrl}
          canSetBackground={canSetBackground}
          canRename={canRename}
          nameOnly={!isGroup}
          onClose={settingsModal.closeModal}
        />
      )}

      {aliasFor && (
        <AliasModal
          roomId={roomId}
          member={aliasFor}
          onClose={() => setAliasFor(null)}
          onSaved={onRosterChanged}
        />
      )}
    </>
  );
}

function MemberItem({
  member,
  self,
  canManage,
  onlyAdmin,
  busy,
  onRemove,
  onSetRole,
  onSetAlias,
  onMessage,
  showWorkStatus,
  roomId,
  typingAllowed,
  onTypingAllowedChange,
}: {
  member: RoomMemberView;
  self: boolean;
  canManage: boolean;
  onlyAdmin: boolean;
  busy: string | null;
  onRemove: () => void;
  onSetRole: (role: RoomMemberRole) => void;
  /** Admins in an agent group: this assistant's name in the group. */
  onSetAlias?: () => void;
  /** Under agent: open a private chat with the group's agent. */
  onMessage?: () => void;
  showWorkStatus?: boolean;
  roomId: string;
  /** Undefined = control hidden. */
  typingAllowed?: boolean;
  onTypingAllowedChange?: (next: boolean) => void;
}) {
  const online = useIsOnline(member.id);
  const shownName = publicDisplayName(member);
  const isAdmin = member.room_role === "admin";
  const rowBusy =
    busy === `remove:${member.id}` || busy === `role:${member.id}`;

  return (
    <li className="flex items-center gap-3 rounded-xl px-2.5 py-2.5 hover:bg-desk-hover">
      <span className="relative shrink-0">
        <Avatar name={shownName} size="sm" userId={member.id} />
        <PresenceDot
          online={online}
          className="absolute -bottom-0.5 -right-0.5 ring-2 ring-paper"
        />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 truncate text-sm font-medium text-desk-text">
          {shownName}
          {self && <span className="text-[12px] text-desk-muted">(you)</span>}
          {isAdmin && (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-desk-accent-soft px-1.5 py-0.5 text-[11px] font-medium text-desk-accent-text">
              <ShieldCheck className="size-3" /> Admin
            </span>
          )}
        </p>
        <p className="text-xs text-desk-muted">
          <span className="capitalize">{member.role}</span>
          {member.is_active === false && " · deactivated"}
          {showWorkStatus && (
            <>
              {" · "}
              <AssistantStatusBadge userId={member.id} />
            </>
          )}
          {onSetAlias && member.room_alias && (
            <> · {publicDisplayName({ ...member, room_alias: null })}</>
          )}
          {typingAllowed ? " · typing allowed" : null}
        </p>
      </div>

      {!self && <PersonMuteButton userId={member.id} name={shownName} />}

      {onMessage && (
        <button
          type="button"
          onClick={onMessage}
          className="shrink-0 rounded-md border border-desk-border px-2.5 py-1 text-[12px] font-medium text-desk-accent-text hover:bg-desk-accent-soft"
        >
          Message
        </button>
      )}

      {onSetAlias && (
        <button
          type="button"
          onClick={onSetAlias}
          className="shrink-0 rounded-md border border-desk-border px-2.5 py-1 text-[12px] font-medium text-desk-accent-text hover:bg-desk-accent-soft"
          title="The name this assistant goes by in this group"
        >
          Set name
        </button>
      )}

      {typingAllowed !== undefined && onTypingAllowedChange && (
        <AssistantTypingAccessButton
          roomId={roomId}
          userId={member.id}
          allowed={typingAllowed}
          onChange={onTypingAllowedChange}
        />
      )}

      {canManage && !self && (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onSetRole(isAdmin ? "member" : "admin")}
            disabled={rowBusy || (isAdmin && onlyAdmin)}
            className="rounded-md px-2 py-1 text-[12px] font-medium text-desk-muted hover:bg-desk-accent-soft hover:text-desk-accent-text disabled:opacity-40"
            title={isAdmin ? "Demote to member" : "Make admin"}
          >
            {isAdmin ? "Demote" : "Make admin"}
          </button>
          <button
            type="button"
            onClick={onRemove}
            disabled={rowBusy}
            className="flex h-8 w-8 items-center justify-center rounded-md text-desk-muted hover:bg-desk-danger-soft hover:text-desk-danger-text disabled:opacity-40"
            aria-label={`Remove ${shownName}`}
            title="Remove from group"
          >
            <UserMinus className="size-4" />
          </button>
        </div>
      )}
    </li>
  );
}

function AddMembersModal({
  roomId,
  existingIds,
  onClose,
  onAdded,
}: {
  roomId: string;
  existingIds: string[];
  onClose: () => void;
  onAdded: () => Promise<void>;
}) {
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const supabase = createClient();
    // Managers, admins, and owners cannot be invited to regular groups.
    void supabase
      .from("profiles")
      .select("id, full_name, public_name, role")
      .eq("is_active", true)
      .in("role", ["assistant", "under_agent", "leader"])
      .order("full_name")
      .then(({ data }) => {
        const existing = new Set(existingIds);
        setCandidates(
          ((data ?? []) as Candidate[]).filter((p) => !existing.has(p.id)),
        );
      });
  }, [existingIds]);

  function toggle(id: string) {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function onAdd() {
    setPending(true);
    setError(null);
    for (const userId of selected) {
      const f = new FormData();
      f.set("room_id", roomId);
      f.set("user_id", userId);
      f.set("history_preset", "full");
      f.set("as_invite", "true");
      const res = await addRoomMember({}, f);
      if (res.error) {
        setError(res.error);
        setPending(false);
        await onAdded();
        return;
      }
    }
    setPending(false);
    await onAdded();
    onClose();
  }

  return (
    <Modal title="Invite members" open onClose={onClose}>
      <div className="space-y-4">
        {error && (
          <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </p>
        )}
        <p className="text-[12px] text-desk-muted">
          They receive an invite to accept. Managers, admins, and owners cannot
          be invited.
        </p>
        <ul className="max-h-64 space-y-1 overflow-y-auto rounded-md border border-desk-border p-2">
          {candidates.map((p) => (
            <li key={p.id}>
              <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-desk-text hover:bg-desk-hover">
                <input
                  type="checkbox"
                  checked={selected.includes(p.id)}
                  onChange={() => toggle(p.id)}
                />
                <span className="flex-1 text-desk-text">{publicDisplayName(p)}</span>
                <span className="text-xs capitalize text-desk-muted">
                  {p.role.replace("_", " ")}
                </span>
              </label>
            </li>
          ))}
          {candidates.length === 0 && (
            <li className="px-2 py-1.5 text-sm text-desk-muted">
              No one left to invite.
            </li>
          )}
        </ul>
        <Button
          type="button"
          onClick={onAdd}
          disabled={pending || selected.length === 0}
          className="w-full"
        >
          {pending
            ? "Sending…"
            : selected.length
              ? `Invite ${selected.length}`
              : "Invite"}
        </Button>
      </div>
    </Modal>
  );
}

function GroupSettingsModal({
  roomId,
  initialName,
  initialAvatar,
  initialBackground = null,
  canSetBackground = false,
  canRename = false,
  nameOnly = false,
  onClose,
}: {
  roomId: string;
  initialName: string;
  initialAvatar: string | null;
  initialBackground?: string | null;
  canSetBackground?: boolean;
  /** Only the Admin role renames groups (0034). */
  canRename?: boolean;
  /** Agent groups: the name is the only setting. */
  nameOnly?: boolean;
  onClose: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(initialAvatar);
  const [backgroundUrl, setBackgroundUrl] = useState<string | null>(
    initialBackground,
  );
  const [uploading, setUploading] = useState(false);
  const [uploadingBg, setUploadingBg] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const bgFileRef = useRef<HTMLInputElement>(null);

  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    setError(null);
    const res = await uploadGroupAvatar(file);
    setUploading(false);
    if (res.error || !res.url) {
      setError(res.error ?? "Could not upload the image.");
      return;
    }
    setAvatarUrl(res.url);
  }

  async function onPickBackground(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadingBg(true);
    setError(null);
    const res = await uploadGroupBackground(roomId, file);
    setUploadingBg(false);
    if (res.error || !res.url) {
      setError(res.error ?? "Could not upload the image.");
      return;
    }
    setBackgroundUrl(res.url);
  }

  async function onSave() {
    setPending(true);
    setError(null);
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Give the group a name.");
      setPending(false);
      return;
    }

    if (canRename && trimmed !== initialName) {
      const f = new FormData();
      f.set("room_id", roomId);
      f.set("name", trimmed);
      const res = await renameRoom({}, f);
      if (res.error) {
        setError(res.error);
        setPending(false);
        return;
      }
    }
    if ((avatarUrl ?? "") !== (initialAvatar ?? "")) {
      const f = new FormData();
      f.set("room_id", roomId);
      f.set("avatar_url", avatarUrl ?? "");
      const res = await setRoomAvatar({}, f);
      if (res.error) {
        setError(res.error);
        setPending(false);
        return;
      }
    }
    if (
      canSetBackground &&
      (backgroundUrl ?? "") !== (initialBackground ?? "")
    ) {
      const res = await setRoomBackground(roomId, backgroundUrl);
      if (res.error) {
        setError(res.error);
        setPending(false);
        return;
      }
    }
    // Name/avatar show in the header and sidebar, which the client router
    // caches; a reload is the reliable way to reflect them everywhere.
    window.location.reload();
  }

  return (
    <Modal title="Group settings" open onClose={onClose}>
      <div className="space-y-4">
        {error && (
          <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </p>
        )}
        {!nameOnly && (
        <div className="flex items-center gap-3">
          <Avatar name={name || "Group"} size="lg" src={avatarUrl} />
          <div className="min-w-0">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              className="rounded-md border border-desk-border px-3 py-1.5 text-sm font-medium text-desk-text hover:bg-desk-hover disabled:opacity-50"
            >
              {uploading ? "Uploading…" : avatarUrl ? "Change image" : "Add image"}
            </button>
            {avatarUrl && (
              <button
                type="button"
                onClick={() => setAvatarUrl(null)}
                className="ml-2 text-sm text-desk-muted hover:text-desk-text"
              >
                Remove
              </button>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            hidden
            onChange={onPick}
          />
        </div>
        )}
        <div>
          <Label htmlFor="settings-name">Name</Label>
          <Input
            id="settings-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="off"
            disabled={!canRename}
          />
          {!canRename && (
            <p className="mt-1 text-[12px] text-desk-muted">Only admins can rename a group.</p>
          )}
        </div>
        {canSetBackground && (
          <div>
            <Label>Chat background</Label>
            <p className="mb-2 text-[12px] text-desk-muted">
              Everyone in this group sees it behind the messages.
            </p>
            <div className="flex items-center gap-3">
              <div
                className="h-14 w-24 shrink-0 rounded-lg border border-desk-border bg-desk-hover bg-cover bg-center"
                style={
                  backgroundUrl
                    ? {
                        backgroundImage: `url("${backgroundUrl.replace(/"/g, "%22")}")`,
                      }
                    : undefined
                }
                aria-hidden
              />
              <div className="min-w-0">
                <button
                  type="button"
                  onClick={() => bgFileRef.current?.click()}
                  disabled={uploadingBg}
                  className="rounded-md border border-desk-border px-3 py-1.5 text-sm font-medium text-desk-text hover:bg-desk-hover disabled:opacity-50"
                >
                  {uploadingBg
                    ? "Uploading…"
                    : backgroundUrl
                      ? "Change background"
                      : "Add background"}
                </button>
                {backgroundUrl && (
                  <button
                    type="button"
                    onClick={() => setBackgroundUrl(null)}
                    className="ml-2 text-sm text-desk-muted hover:text-desk-text"
                  >
                    Remove
                  </button>
                )}
                <p className="mt-1 text-[12px] text-desk-muted">
                  JPG, PNG or WEBP. 5 MB or smaller.
                </p>
              </div>
            </div>
            <input
              ref={bgFileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={onPickBackground}
            />
          </div>
        )}
        <Button
          type="button"
          onClick={onSave}
          disabled={pending || uploading}
          className="w-full"
        >
          {pending ? "Saving…" : "Save changes"}
        </Button>
      </div>
    </Modal>
  );
}

/** Admin: the name an assistant goes by in this agent group only. */
function AliasModal({
  roomId,
  member,
  onClose,
  onSaved,
}: {
  roomId: string;
  member: RoomMemberView;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const defaultName = publicDisplayName({ ...member, room_alias: null });
  const [alias, setAlias] = useState(member.room_alias ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(value: string) {
    setPending(true);
    setError(null);
    const { error: rpcError } = await createClient().rpc("set_room_member_alias", {
      p_room: roomId,
      p_user: member.id,
      p_alias: value.trim(),
    });
    if (rpcError) {
      setError(rpcError.message || "Could not save the name.");
      setPending(false);
      return;
    }
    await onSaved();
    onClose();
  }

  return (
    <Modal title="Name in this group" open onClose={onClose}>
      <div className="space-y-4">
        {error && (
          <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
            {error}
          </p>
        )}
        <div>
          <Label htmlFor="alias-name">Display name</Label>
          <Input
            id="alias-name"
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder={defaultName}
            maxLength={80}
            autoComplete="off"
            autoFocus
          />
          <p className="mt-1 text-[12px] text-desk-muted">
            Shown for {defaultName} everywhere in this agent group. Leave empty to
            use their own name.
          </p>
        </div>
        <div className="flex gap-2">
          {member.room_alias && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => void save("")}
              disabled={pending}
              className="flex-1"
            >
              Use own name
            </Button>
          )}
          <Button
            type="button"
            onClick={() => void save(alias)}
            disabled={pending}
            className="flex-1"
          >
            {pending ? "Saving…" : "Save"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
