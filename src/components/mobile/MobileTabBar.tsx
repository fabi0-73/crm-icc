"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  ChevronRight,
  Clock,
  ContactRound,
  LogOut,
  MessageCircle,
  ScrollText,
  UserCog,
} from "lucide-react";
import { useRooms } from "@/components/rooms/RoomsProvider";
import { SignOutButton } from "@/components/SignOutButton";
import { useIsOnline } from "@/components/presence/PresenceProvider";
import { Avatar } from "@/components/Avatar";
import { publicDisplayName } from "@/lib/display-name";
import { PresenceDot } from "@/components/PresenceDot";
import { AssistantStatusControl } from "@/components/AssistantStatusControl";
import { AssistantStatusBoard } from "@/components/AssistantStatusBoard";
import { OfficeClockButton } from "@/components/OfficeClockButton";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from "@/components/uikit/drawer";
import type { Profile } from "@/lib/types";

/** Admin destinations that live inside the "You" drawer on mobile. */
const DRAWER_NAV: {
  href: string;
  label: string;
  sub: string;
  roles: Profile["role"][];
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  {
    href: "/agents",
    label: "Agents",
    sub: "Directory and assignments",
    roles: ["admin", "owner"],
    icon: ContactRound,
  },
  {
    href: "/admin/users",
    label: "User management",
    sub: "Create staff logins and reset passwords",
    roles: ["admin", "owner", "manager"],
    icon: UserCog,
  },
  {
    href: "/admin/clock",
    label: "Clock",
    sub: "Clock in, clock out, and work status",
    roles: ["admin", "owner", "manager"],
    icon: Clock,
  },
  {
    href: "/admin/audit",
    label: "Audit log",
    sub: "Recent admin activity",
    roles: ["admin", "owner", "manager"],
    icon: ScrollText,
  },
];

function TabButton({
  active,
  label,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-1 flex-col items-center gap-0.5 pt-2 pb-1"
    >
      <span
        className={`relative flex h-8 min-w-14 items-center justify-center rounded-[9px] transition-colors ${
          active ? "bg-desk-accent text-desk-on-accent" : "text-desk-faint"
        }`}
      >
        {children}
      </span>
      <span
        className={`text-[11px] font-medium ${
          active ? "text-desk-text" : "text-desk-faint"
        }`}
      >
        {label}
      </span>
    </button>
  );
}

/** Bottom navigation for phones — the mobile face of the dark desktop
 *  sidebar. Hidden inside a conversation so chat gets the full screen. */
export function MobileTabBar({ profile }: { profile: Profile }) {
  const pathname = usePathname();
  const router = useRouter();
  const { rooms } = useRooms();
  const [youOpen, setYouOpen] = useState(false);
  const selfOnline = useIsOnline(profile.id);

  // Conversations are immersive — no bar inside a room.
  if (/^\/rooms\/[0-9a-f-]{36}/.test(pathname)) return null;

  const unread = rooms.reduce((n, r) => n + r.unread_count, 0);
  const drawerNav = DRAWER_NAV.filter((n) => n.roles.includes(profile.role));
  const chatsActive = pathname === "/rooms" || pathname.startsWith("/rooms/");
  const agentsActive = pathname.startsWith("/agents");
  const showAgentsTab = drawerNav.some((n) => n.href === "/agents");

  return (
    <>
      <nav
        className="shrink-0 border-t border-desk-border bg-desk-footer pb-[env(safe-area-inset-bottom)] sm:hidden"
        aria-label="Primary"
      >
        <div className="flex items-stretch px-2">
          <TabButton
            active={chatsActive}
            label="Chats"
            onClick={() => router.push("/rooms")}
          >
            <MessageCircle className="size-[22px]" strokeWidth={1.75} />
            {unread > 0 && (
              <span className="absolute -top-1 -right-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-desk-accent px-1 text-[10px] font-bold text-desk-on-accent ring-2 ring-desk-footer">
                {unread > 99 ? "99+" : unread}
              </span>
            )}
          </TabButton>

          {showAgentsTab && (
            <TabButton
              active={agentsActive}
              label="Agents"
              onClick={() => router.push("/agents")}
            >
              <ContactRound className="size-[22px]" strokeWidth={1.75} />
            </TabButton>
          )}

          <TabButton active={youOpen} label="You" onClick={() => setYouOpen(true)}>
            <Avatar
              name={publicDisplayName(profile)}
              size="sm"
              userId={profile.id}
              className="!h-6 !w-6 !text-[9px]"
            />
          </TabButton>
        </div>
      </nav>

      <Drawer open={youOpen} onOpenChange={setYouOpen} showSwipeHandle>
        <DrawerContent>
          <DrawerHeader className="sr-only">
            <DrawerTitle>Your account</DrawerTitle>
          </DrawerHeader>

          <div className="px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
            <Link
              href="/account"
              onClick={() => setYouOpen(false)}
              className="-mx-2 flex items-center gap-3 rounded-[12px] px-2 py-3 active:bg-desk-hover"
            >
              <span className="relative shrink-0">
                <Avatar name={publicDisplayName(profile)} userId={profile.id} />
                <PresenceDot
                  online={selfOnline}
                  className="absolute -bottom-0.5 -right-0.5 ring-2 ring-desk-panel"
                />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-[15px] font-semibold text-desk-text">
                  {publicDisplayName(profile)}
                </p>
                <p className="text-[13px] text-desk-muted">
                  Account &amp; password
                </p>
              </div>
              <ChevronRight className="size-4 shrink-0 text-desk-faint" />
            </Link>

            {(profile.role === "assistant" || profile.role === "manager") && (
              <div className="mt-2 rounded-[12px] border border-desk-border bg-desk-panel p-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[12px] font-medium text-desk-muted">Your status</p>
                  <OfficeClockButton />
                </div>
                <AssistantStatusControl />
              </div>
            )}

            {(profile.role === "admin" ||
              profile.role === "owner" ||
              profile.role === "manager") && (
              <div className="mt-2">
                <AssistantStatusBoard />
              </div>
            )}

            {drawerNav.length > 0 && (
              <div className="mt-1 overflow-hidden rounded-[12px] border border-desk-border bg-desk-panel">
                {drawerNav.map((item, i) => (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setYouOpen(false)}
                    className={`flex items-center gap-3 px-3.5 py-3 active:bg-desk-hover ${
                      i > 0 ? "border-t border-desk-border" : ""
                    }`}
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-desk-soft text-desk-secondary">
                      <item.icon className="size-[18px]" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[15px] font-medium text-desk-text">
                        {item.label}
                      </span>
                      <span className="block text-[12px] text-desk-muted">
                        {item.sub}
                      </span>
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-desk-faint" />
                  </Link>
                ))}
              </div>
            )}

            <SignOutButton className="mt-3 flex w-full items-center gap-3 rounded-[12px] border border-desk-border bg-desk-panel px-3.5 py-3 text-left active:bg-desk-hover disabled:opacity-50">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-desk-danger-soft text-desk-danger-text">
                <LogOut className="size-[18px]" />
              </span>
              <span className="text-[15px] font-medium text-desk-danger-text">
                Sign out
              </span>
            </SignOutButton>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  );
}
