/**
 * A small emoji per kind of conversation, so the chat list reads at a glance
 * instead of a column of identical "#" marks. Pure decoration: nothing
 * depends on it, and a room with its own picture keeps the picture.
 */
export function roomEmoji(room: { type: string; name?: string | null }): string {
  const name = (room.name ?? "").toLowerCase();
  if (room.type === "agent_workspace") return "🧑‍💼";
  if (/appointment/.test(name)) return "📅";
  if (/report/.test(name)) return "📝";
  if (room.type === "dm") return "💬";
  return "👥";
}

/** Status marks for the Break / Working board. */
export const STATUS_EMOJI = {
  working: "🟢",
  break: "☕",
  off: "🌙",
} as const;
