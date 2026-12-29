import type { Role } from "@/lib/types";

/** ICC Remote, the group where everyone shares their screen. */
export const SCREEN_SHARE_ROOM_ID = "2f5d42ad-0932-4227-a47c-133926b90047";

export function canManageScreenShareRoster(role: Role | string | null | undefined) {
  return role === "admin" || role === "owner" || role === "manager";
}

export type ScreenShareExpected = {
  user_id: string;
  full_name: string;
  public_name: string | null;
  role: string;
  clock_in_at: string;
  worked_seconds: number;
  goal_seconds: number;
  work_status: string;
};

export type ScreenShareMissing = {
  user_id: string;
  call_id: string;
  video: boolean;
  name: string;
  missing_since: string;
};

export function formatShiftProgress(worked: number, goal: number) {
  const h = Math.floor(worked / 3600);
  const m = Math.floor((worked % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m of ${Math.round(goal / 3600)}h`;
}

export function formatClockIn(iso: string) {
  return new Date(iso).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
}
