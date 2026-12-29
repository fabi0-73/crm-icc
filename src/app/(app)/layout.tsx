import { redirect } from "next/navigation";
import { headers } from "next/headers";
import { SidebarShell } from "@/components/sidebar/SidebarShell";
import { CallProvider } from "@/components/call/CallProvider";
import { PresenceProvider } from "@/components/presence/PresenceProvider";
import { AssistantStatusProvider } from "@/components/presence/AssistantStatusProvider";
import { DialerIdleReporter } from "@/components/presence/DialerIdleReporter";
import { ProfileAvatarsProvider } from "@/components/presence/ProfileAvatarsProvider";
import { KeyboardInsets } from "@/components/mobile/KeyboardInsets";
import { PushRegistrar } from "@/components/PushRegistrar";
import { NotificationPrompt } from "@/components/NotificationPrompt";
import { UpdateWatcher } from "@/components/UpdateWatcher";
import { DesktopUpdatePrompt } from "@/components/DesktopUpdatePrompt";
import { ShellVersionCapture } from "@/components/account/ShellVersionCapture";
import { requireProfile } from "@/lib/auth";
import { publicDisplayName } from "@/lib/display-name";
import { sitePath } from "@/lib/site-url";
import type { MyRoom } from "@/lib/types";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Only the identity lookup may bounce the request; a failing rooms
  // query must surface as an error, not as a redirect to a page that
  // sends the (valid) session straight back here.
  let ctx;
  try {
    ctx = await requireProfile();
  } catch (err) {
    // A timed-out profile read is not a deactivation. Keep the session
    // and ask the person to reload, instead of signing them out.
    if (err instanceof Error && err.message === "Profile unavailable") {
      return (
        <main className="flex min-h-dvh items-center justify-center bg-hero px-4 text-center text-white">
          <div>
            <p className="text-lg font-semibold">ICC Desk is busy. Reload in a moment.</p>
            <p className="mt-2 text-sm text-white/70">Your account is still signed in.</p>
          </div>
        </main>
      );
    }
    // The session is real but unusable (deactivated or missing profile).
    // Clear it in the route handler — a layout cannot write cookies, and
    // /login would bounce this still-valid session back to /rooms.
    const h = await headers();
    redirect(sitePath("/auth/signout?reason=inactive", h));
  }

  const { supabase, profile } = ctx;

  // Everyone — agents included — gets the sidebar dashboard now. Agents have
  // their workspace and any agent↔assistant DMs to navigate between, so they
  // get the same groups + direct-messages rail as staff (get_my_rooms is
  // membership-keyed, so it simply returns the rooms the agent belongs to).
  const { data, error: roomsError } = await supabase.rpc("get_my_rooms");
  if (roomsError) {
    throw new Error(roomsError.message);
  }
  return (
    <ProfileAvatarsProvider
      initial={{ [profile.id]: profile.avatar_url ?? null }}
    >
      <CallProvider
        userId={profile.id}
        userName={publicDisplayName(profile)}
        userRole={profile.role}
      >
        <PresenceProvider userId={profile.id} role={profile.role}>
          <AssistantStatusProvider userId={profile.id} role={profile.role}>
          <KeyboardInsets />
          <PushRegistrar />
          <NotificationPrompt />
          <UpdateWatcher />
          <ShellVersionCapture />
          <DesktopUpdatePrompt />
          <DialerIdleReporter />
          <SidebarShell
            profile={profile}
            initialRooms={(data ?? []) as MyRoom[]}
          >
            {children}
          </SidebarShell>
          </AssistantStatusProvider>
        </PresenceProvider>
      </CallProvider>
    </ProfileAvatarsProvider>
  );
}
