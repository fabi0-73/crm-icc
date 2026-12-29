"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useRooms } from "@/components/rooms/RoomsProvider";
import { SignOutButton } from "@/components/SignOutButton";
import { useIsOnline } from "@/components/presence/PresenceProvider";
import { Avatar } from "@/components/Avatar";
import { publicDisplayName } from "@/lib/display-name";
import { PresenceDot } from "@/components/PresenceDot";
import { NewGroupButton } from "@/components/NewGroupButton";
import { NewDmButton } from "@/components/NewDmButton";
import { RoomInvitesBanner } from "@/components/RoomInvitesBanner";
import { SignOutIcon } from "@/components/icons";
import { roomEmoji } from "@/lib/room-emoji";
import {
  BellOff,
  CalendarDays,
  ClipboardList,
  Clock3,
  Pin,
  Search,
  Users,
  UserSquare2,
} from "lucide-react";
import { AssistantStatusControl } from "@/components/AssistantStatusControl";
import { AssistantStatusBoard } from "@/components/AssistantStatusBoard";
import { OfficeClockButton } from "@/components/OfficeClockButton";
import { useRoomMuted } from "@/lib/mutes";
import { OPEN_SEARCH_EVENT } from "@/components/GlobalSearch";
import { hasAdminPowers } from "@/lib/roles";
import { Badge } from "@/components/desk";
import type { MyRoom, Profile } from "@/lib/types";

export const NAV: {
  href: string;
  label: string;
  roles: Profile["role"][];
  icon: React.ReactNode;
}[] = [
  {
    href: "/agents",
    label: "Agents",
    roles: ["admin", "owner"],
    icon: <UserSquare2 className="size-4" aria-hidden />,
  },
  {
    href: "/admin/users",
    label: "Users",
    roles: ["admin", "owner", "manager"],
    icon: <Users className="size-4" aria-hidden />,
  },
  {
    href: "/admin/clock",
    label: "Clock",
    roles: ["admin", "owner", "manager"],
    icon: <Clock3 className="size-4" aria-hidden />,
  },
  {
    href: "/admin/audit",
    label: "Audit",
    roles: ["admin", "owner", "manager"],
    icon: <ClipboardList className="size-4" aria-hidden />,
  },
];

function shortcutHint() {
  return "Ctrl K";
}

function RoomRow({ room, active }: { room: MyRoom; active: boolean }) {
  const { setPinned } = useRooms();
  const online = useIsOnline(room.dm_other_user_id);
  const muted = useRoomMuted(room.room_id);
  const pinned = Boolean(room.pinned_at);
  const unread = room.unread_count > 0 && !muted;
  return (
    <Link
      href={`/rooms/${room.room_id}`}
      className={`group flex h-11 items-center gap-2.5 rounded-[10px] px-2.5 text-[13px] leading-snug transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent ${
        active
          ? "bg-desk-row font-semibold text-desk-text"
          : "text-desk-secondary hover:bg-desk-hover hover:text-desk-text"
      }`}
    >
      {room.type === "dm" ? (
        <span className="relative shrink-0">
          <Avatar
            name={room.display_name}
            size="xs"
            userId={room.dm_other_user_id}
          />
          <PresenceDot
            online={online}
            className="absolute -bottom-0.5 -right-0.5 ring-2 ring-desk-sidebar"
          />
        </span>
      ) : room.avatar_url ? (
        <Avatar name={room.display_name} size="xs" src={room.avatar_url} />
      ) : (
        <span
          aria-hidden
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-desk-accent-border bg-desk-accent-soft text-center text-[11px] font-bold text-desk-accent-text"
        >
          {room.display_name.toLowerCase().includes("icc")
            ? "ICC"
            : roomEmoji(room)}
        </span>
      )}
      <span
        className={`min-w-0 flex-1 truncate ${
          unread && !active ? "font-semibold text-desk-text" : "font-medium"
        }`}
      >
        {room.display_name}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          title={pinned ? "Unpin chat" : "Pin chat"}
          aria-label={pinned ? "Unpin chat" : "Pin chat"}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void setPinned(room.room_id, !pinned);
          }}
          className={`flex h-7 w-7 items-center justify-center rounded-md text-desk-faint transition-opacity hover:bg-desk-hover hover:text-desk-text ${
            pinned
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
          }`}
        >
          <Pin className={`size-3.5 ${pinned ? "fill-current" : ""}`} />
        </button>
        {muted && (
          <BellOff
            className="size-3.5 opacity-0 group-hover:opacity-50 focus-visible:opacity-50"
            aria-label="Muted"
          />
        )}
        {room.appointment_count != null && room.appointment_count > 0 && (
          <span
            className="flex items-center gap-0.5 text-[12px] tabular-nums text-desk-faint"
            title={`${room.appointment_count} booked today`}
          >
            <CalendarDays className="size-3.5" aria-hidden />
            {room.appointment_count}
          </span>
        )}
        <Badge count={room.unread_count} />
      </span>
    </Link>
  );
}

function SectionHeader({
  label,
  action,
}: {
  label: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mt-4 mb-1.5 flex items-center justify-between px-2.5">
      <p className="desk-label">{label}</p>
      {action}
    </div>
  );
}

export function Sidebar({ profile }: { profile: Profile }) {
  const { rooms } = useRooms();
  const pathname = usePathname();
  const selfOnline = useIsOnline(profile.id);

  const channels = rooms.filter((r) => r.type !== "dm");
  const dms = rooms.filter((r) => r.type === "dm");
  const canCreateGroup =
    hasAdminPowers(profile.role) ||
    profile.role === "manager" ||
    profile.role === "assistant";
  const nav = NAV.filter((n) => n.roles.includes(profile.role));

  const showStatus =
    profile.role === "assistant" || profile.role === "manager";

  return (
    <aside className="hidden w-72 shrink-0 flex-col border-r border-[#232938] bg-desk-sidebar text-desk-text sm:flex">
      <div className="flex items-center gap-2 border-b border-[#232938] px-3 py-3">
        <Link
          href="/rooms"
          aria-label="ICC Desk"
          className="flex min-w-0 flex-1 items-center gap-2.5"
        >
          <img
            src="/logo-sm.png"
            alt=""
            width={32}
            height={32}
            className="h-8 w-8 shrink-0 rounded-full object-cover"
          />
          <span className="text-[16px] font-bold tracking-tight">Desk</span>
        </Link>
        <OfficeClockButton dark />
      </div>

      <div className="flex min-h-0 flex-1 flex-col px-2.5">
        <button
          type="button"
          onClick={() =>
            window.dispatchEvent(new CustomEvent(OPEN_SEARCH_EVENT))
          }
          className="mt-3 flex h-10 w-full items-center gap-2 rounded-[10px] border border-desk-border bg-desk-alt px-2.5 text-[13px] text-desk-muted transition-colors hover:bg-desk-hover hover:text-desk-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent"
        >
          <Search className="size-4 shrink-0 opacity-70" />
          <span className="min-w-0 flex-1 truncate text-left">
            Search people and chats
          </span>
          <span className="shrink-0 rounded-md border border-desk-border px-1.5 py-0.5 text-[10px] tabular-nums text-desk-faint">
            {shortcutHint()}
          </span>
        </button>

        {nav.length > 0 && (
          <nav className="mt-3 grid grid-cols-2 gap-1.5">
            {nav.map((l) => {
              const active =
                pathname === l.href || pathname.startsWith(`${l.href}/`);
              return (
                <Link
                  key={l.href}
                  href={l.href}
                  className={`flex h-10 items-center justify-center gap-1.5 rounded-[10px] text-[12px] font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent ${
                    active
                      ? "border border-desk-accent-border bg-desk-accent-soft text-desk-accent-text"
                      : "border border-transparent bg-desk-alt text-desk-secondary hover:bg-desk-hover hover:text-desk-text"
                  }`}
                >
                  <span className="text-desk-accent-text">{l.icon}</span>
                  {l.label}
                </Link>
              );
            })}
          </nav>
        )}

        <div className="mt-3">
          <AssistantStatusBoard dark />
        </div>

        <RoomInvitesBanner dark />

        <div className="min-h-0 flex-1 overflow-y-auto pb-3">
          <SectionHeader
            label="Channels"
            action={canCreateGroup ? <NewGroupButton compact dark /> : undefined}
          />
          <div className="space-y-0.5">
            {channels.map((r) => (
              <RoomRow
                key={r.room_id}
                room={r}
                active={pathname === `/rooms/${r.room_id}`}
              />
            ))}
            {channels.length === 0 && (
              <p className="px-2 py-1 text-[12px] text-desk-faint">
                No channels yet
              </p>
            )}
          </div>

          <SectionHeader
            label="Direct messages"
            action={
              profile.contact_only_user_id ? undefined : <NewDmButton dark />
            }
          />
          <div className="space-y-0.5">
            {dms.map((r) => (
              <RoomRow
                key={r.room_id}
                room={r}
                active={pathname === `/rooms/${r.room_id}`}
              />
            ))}
            {dms.length === 0 && (
              <p className="px-2 py-1 text-[12px] text-desk-faint">
                No direct messages yet
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="border-t border-[#232938] bg-desk-footer px-2.5 py-2.5">
        <div className="flex items-start gap-2">
          <Link
            href="/account"
            className="mt-0.5 shrink-0 rounded-[9px] p-0.5 hover:bg-desk-hover"
            title="Account & password"
            aria-label={`Account · ${publicDisplayName(profile)}`}
          >
            <span className="relative block">
              <Avatar
                name={publicDisplayName(profile)}
                size="sm"
                userId={profile.id}
              />
              <PresenceDot
                online={selfOnline}
                className="absolute -bottom-0.5 -right-0.5 ring-2 ring-desk-footer"
              />
            </span>
          </Link>
          <div className="min-w-0 flex-1">
            {showStatus ? (
              <AssistantStatusControl compact />
            ) : (
              <Link
                href="/account"
                className="block truncate text-[13px] font-medium hover:underline"
                title="Account & password"
              >
                {publicDisplayName(profile)}
              </Link>
            )}
          </div>
          <SignOutButton
            className="mt-0.5 rounded-[9px] p-1.5 text-desk-muted hover:bg-desk-hover hover:text-desk-text disabled:opacity-50"
            aria-label="Sign out"
            title="Sign out"
          >
            <SignOutIcon />
          </SignOutButton>
        </div>
      </div>
    </aside>
  );
}
