import { requireProfile } from "@/lib/auth";
import { hasAdminPowers } from "@/lib/roles";
import { MobileChatsScreen } from "@/components/rooms/MobileChatsScreen";
import { DeskHome } from "@/components/rooms/DeskHome";

export default async function RoomsPage() {
  const { profile } = await requireProfile();

  const canCreateGroup =
    hasAdminPowers(profile.role) ||
    profile.role === "manager" ||
    profile.role === "assistant";

  const firstName =
    (profile.full_name ?? "").trim().split(/\s+/)[0] || "there";

  const canSeeUsers =
    profile.role === "admin" ||
    profile.role === "owner" ||
    profile.role === "manager";
  const canSeeClock = canSeeUsers;

  return (
    <>
      <div className="h-full sm:hidden">
        <MobileChatsScreen
          canCreateGroup={canCreateGroup}
          contactOnly={Boolean(profile.contact_only_user_id)}
        />
      </div>
      <div className="hidden h-full sm:block">
        <DeskHome
          firstName={firstName}
          canSeeUsers={canSeeUsers}
          canSeeClock={canSeeClock}
        />
      </div>
    </>
  );
}
