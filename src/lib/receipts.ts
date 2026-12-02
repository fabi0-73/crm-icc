import type { DeliveryStatus } from "@/components/MessageStatus";
import type { RoomMemberView } from "@/lib/types";

type ReceiptMember = Pick<
  RoomMemberView,
  "id" | "last_read_at" | "last_delivered_at"
>;

function reached(stamp: string | null | undefined, t: number): boolean {
  return stamp != null && Date.parse(stamp) >= t;
}

/**
 * Members (excluding the sender) whose last_read_at is at or after this
 * message. In own-messages-only rooms, only admins/managers/owners count.
 */
export function seenByMembers(
  createdAt: string,
  senderId: string | null,
  members: RoomMemberView[],
  ownMessagesOnly = false,
): RoomMemberView[] {
  const sentAt = Date.parse(createdAt);
  if (Number.isNaN(sentAt)) return [];
  return members
    .filter(
      (m) =>
        m.id !== senderId &&
        (!ownMessagesOnly ||
          m.role === "admin" ||
          m.role === "owner" ||
          m.role === "manager") &&
        reached(m.last_read_at, sentAt),
    )
    .sort(
      (a, b) => Date.parse(a.last_read_at!) - Date.parse(b.last_read_at!),
    );
}

/**
 * Receipt state for one of the viewer's own messages, from the live roster:
 *  - seen      — every other member has read past it
 *  - delivered — it reached at least one other member's device (their
 *                last_delivered_at, or a read — reading implies delivery)
 *  - sent      — stored, but nobody else's app has received it yet
 */
export function deliveryStatus(
  createdAt: string,
  members: ReceiptMember[],
  senderId: string,
): DeliveryStatus {
  const others = members.filter((m) => m.id !== senderId);
  if (others.length === 0) return "sent";
  const t = Date.parse(createdAt);
  if (others.every((m) => reached(m.last_read_at, t))) return "seen";
  if (
    others.some(
      (m) => reached(m.last_delivered_at, t) || reached(m.last_read_at, t),
    )
  ) {
    return "delivered";
  }
  return "sent";
}
