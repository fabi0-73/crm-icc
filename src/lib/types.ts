export type Role = "admin" | "manager" | "assistant" | "agent" | "under_agent" | "leader" | "owner";

export type Profile = {
  id: string;
  full_name: string;
  role: Role;
  is_active: boolean;
  created_at: string;
  /** Profile picture (public URL); null until the person uploads one. */
  avatar_url?: string | null;
  /** Chat-facing alias (assistants and agents); see lib/display-name. */
  public_name?: string | null;
  /**
   * When set, this person may only have a DM with that user
   * (self-registered agents locked to Enxhi Sulaj).
   */
  contact_only_user_id?: string | null;
};

export type Agent = {
  id: string;
  user_id: string;
  display_name: string;
  status: "active" | "archived";
  created_by: string;
  created_at: string;
};

export type Assignment = {
  id: string;
  agent_id: string;
  assistant_id: string;
  assigned_at: string;
  assigned_by: string;
  removed_at: string | null;
  removed_by: string | null;
  removal_reason: string | null;
};

export type RoomType = "agent_workspace" | "group" | "dm";

export type Room = {
  id: string;
  type: RoomType;
  agent_id: string | null;
  name: string;
  created_by: string;
  created_at: string;
  /** Group image (public URL); null for DMs and un-imaged groups. */
  avatar_url?: string | null;
  /** Chat wallpaper behind the message stream. Groups and agent workspaces. */
  background_url?: string | null;
};

export type RoomMember = {
  room_id: string;
  user_id: string;
  can_view_history_from: string | null;
  last_read_at: string;
  last_delivered_at: string;
  added_at: string;
  added_by: string;
  role: RoomMemberRole;
};

/** A room member joined to their profile, as the chat roster shows them. */
export type RoomMemberView = {
  id: string;
  full_name: string;
  /** The person's app-wide role (admin/manager/assistant/agent). */
  role: Role;
  is_active: boolean | null;
  /** Their standing in THIS room. */
  room_role: RoomMemberRole;
  /** When they last read the room — drives per-message seen state. */
  last_read_at?: string | null;
  /** When a message in this room last reached one of their devices. */
  last_delivered_at?: string | null;
  /** Profile picture (public URL); null until the person uploads one. */
  avatar_url?: string | null;
  /** Chat-facing alias; show publicDisplayName(member), not full_name. */
  public_name?: string | null;
  /** The name an admin set for them in this agent group. */
  room_alias?: string | null;
};

export type MessageKind = "text" | "file" | "system";

export type Message = {
  id: string;
  room_id: string;
  sender_id: string | null;
  kind: MessageKind;
  body: string;
  attachment_path: string | null;
  attachment_name: string | null;
  attachment_size: number | null;
  attachment_mime: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
  /** Id of the message this one replies to, if any. */
  reply_to: string | null;
  /** Set when the sender has edited the body. */
  edited_at: string | null;
  /** Set when the message was deleted (soft tombstone). */
  deleted_at: string | null;
  /** Set while the message is pinned (admins/managers only). */
  pinned_at: string | null;
  pinned_by: string | null;
  /** Emoji reactions: emoji → ids of the people who reacted (0027). */
  reactions?: Record<string, string[]> | null;
};

export type AuditLog = {
  id: number;
  actor_id: string | null;
  action: string;
  target_type: string;
  target_id: string | null;
  room_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

export type RoomMemberRole = "admin" | "member";

export type MyRoom = {
  room_id: string;
  name: string;
  /** Other member's name for DMs; equals name otherwise. */
  display_name: string;
  type: RoomType;
  agent_id: string | null;
  /** Group avatar (public URL); null for DMs and un-imaged groups. */
  avatar_url: string | null;
  /** Non-null exactly when type === "dm" — for presence/avatar. */
  dm_other_user_id: string | null;
  last_message_at: string | null;
  last_message_body: string | null;
  last_message_kind: MessageKind | null;
  last_message_sender: string | null;
  unread_count: number;
  /** Agent groups, for admins and managers only; null otherwise. */
  appointment_count?: number | null;
  /** Personal pin; only this user sees it. */
  pinned_at?: string | null;
};

export type HistoryPreset =
  | "full"
  | "last_30_days"
  | "last_7_days"
  | "from_today"
  | "none";
