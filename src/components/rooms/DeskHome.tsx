"use client";

import Link from "next/link";
import { useMemo } from "react";
import { Clock3, Search, Users } from "lucide-react";
import { useRooms } from "@/components/rooms/RoomsProvider";
import { OPEN_SEARCH_EVENT } from "@/components/GlobalSearch";
import { Badge } from "@/components/desk";
import { Button } from "@/components/ui/Button";
import { Avatar } from "@/components/Avatar";
import { roomEmoji } from "@/lib/room-emoji";

function greeting() {
  // Server and the first client paint must use the same hour. Staff PCs
  // are often on US time while the VPS is on Tirane time.
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hourCycle: "h23",
      timeZone: "Europe/Tirane",
    }).format(new Date()),
  );
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

export function DeskHome({
  firstName,
  canSeeUsers,
  canSeeClock,
}: {
  firstName: string;
  canSeeUsers: boolean;
  canSeeClock: boolean;
}) {
  const { rooms } = useRooms();

  const { unreadMessages, unreadConversations, mostUnread } = useMemo(() => {
    const withUnread = rooms
      .filter((r) => r.unread_count > 0)
      .sort((a, b) => b.unread_count - a.unread_count);
    return {
      unreadMessages: withUnread.reduce((n, r) => n + r.unread_count, 0),
      unreadConversations: withUnread.length,
      mostUnread: withUnread.slice(0, 4),
    };
  }, [rooms]);

  return (
    <div className="flex h-full flex-col bg-desk-page">
      <div className="flex h-16 shrink-0 items-center justify-between border-b border-desk-border bg-desk-alt px-5">
        <h1 className="text-[18px] font-bold text-desk-text">Home</h1>
        <Button
          variant="primary"
          size="toolbar"
          onClick={() =>
            window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT))
          }
        >
          New message
        </Button>
      </div>

      <div className="flex flex-1 justify-center overflow-y-auto px-5 py-10">
        <div className="w-full max-w-[720px]">
          <h2 className="text-[28px] font-bold leading-tight text-desk-text">
            {greeting()}, {firstName}
          </h2>
          <p className="mt-2 text-[14px] text-desk-muted">
            {unreadMessages > 0
              ? `You have ${unreadMessages} unread message${unreadMessages === 1 ? "" : "s"} across ${unreadConversations} conversation${unreadConversations === 1 ? "" : "s"}`
              : "You are all caught up — no unread messages."}
          </p>

          <div className="mt-8 grid grid-cols-3 gap-3">
            {(
              [
                {
                  key: "search",
                  label: "Search",
                  icon: <Search className="size-5" />,
                  onClick: () =>
                    window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT)),
                  href: null as string | null,
                  show: true,
                },
                {
                  key: "clock",
                  label: "Clock",
                  icon: <Clock3 className="size-5" />,
                  onClick: null as (() => void) | null,
                  href: "/admin/clock",
                  show: canSeeClock,
                },
                {
                  key: "users",
                  label: "Users",
                  icon: <Users className="size-5" />,
                  onClick: null,
                  href: "/admin/users",
                  show: canSeeUsers,
                },
              ] as const
            )
              .filter((t) => t.show)
              .map((t) => {
                const className =
                  "flex h-[72px] flex-col items-center justify-center gap-1.5 rounded-[12px] border border-desk-border bg-desk-panel text-[13px] font-semibold text-desk-secondary transition-colors hover:bg-desk-hover hover:text-desk-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent";
                if (t.href) {
                  return (
                    <Link key={t.key} href={t.href} className={className}>
                      <span className="text-desk-accent-text">{t.icon}</span>
                      {t.label}
                    </Link>
                  );
                }
                return (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => t.onClick?.()}
                    className={className}
                  >
                    <span className="text-desk-accent-text">{t.icon}</span>
                    {t.label}
                  </button>
                );
              })}
          </div>

          {mostUnread.length > 0 && (
            <div className="mt-8 overflow-hidden rounded-[12px] border border-desk-border bg-desk-panel">
              <div className="border-b border-desk-border bg-desk-alt px-4 py-3">
                <p className="text-[13px] font-semibold text-desk-text">
                  Most unread
                </p>
              </div>
              <ul>
                {mostUnread.map((r) => (
                  <li key={r.room_id} className="border-b border-desk-soft last:border-0">
                    <Link
                      href={`/rooms/${r.room_id}`}
                      className="flex h-12 items-center gap-3 px-4 hover:bg-desk-hover"
                    >
                      {r.type === "dm" ? (
                        <Avatar
                          name={r.display_name}
                          size="xs"
                          userId={r.dm_other_user_id}
                        />
                      ) : (
                        <span className="flex h-7 w-7 items-center justify-center text-[15px]">
                          {roomEmoji(r)}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-desk-text">
                        {r.display_name}
                      </span>
                      <Badge count={r.unread_count} />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <p className="mt-8 text-center text-[13px] text-desk-faint">
            Or pick any channel or direct message from the sidebar to start.
          </p>
        </div>
      </div>
    </div>
  );
}
