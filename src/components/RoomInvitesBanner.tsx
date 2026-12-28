"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";

type Invite = {
  id: string;
  room_id: string;
  room_name: string;
  invited_by: string;
  invited_by_name: string;
  created_at: string;
};

/**
 * Pending group invites for the signed-in user. Accept joins the group;
 * Decline removes the invite.
 *
 * Sidebar + mobile both mount this component, so the realtime topic must be
 * unique per instance — reusing one name throws after subscribe() and blew
 * up the iOS Home Screen app with "Something went wrong".
 */
export function RoomInvitesBanner({ dark = false }: { dark?: boolean }) {
  const supabase = useMemo(() => createClient(), []);
  const router = useRouter();
  const instanceId = useId().replace(/:/g, "");
  const [invites, setInvites] = useState<Invite[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const { data } = await supabase.rpc("list_my_room_invites");
      setInvites((data ?? []) as Invite[]);
    } catch {
      /* keep last list; never throw into the page error boundary */
    }
  }, [supabase]);

  useEffect(() => {
    let cancelled = false;
    void load();

    const refresh = () => {
      if (cancelled || document.visibilityState !== "visible") return;
      void load();
    };

    // Poll + focus is enough for invites; realtime is best-effort only.
    const poll = window.setInterval(refresh, 20_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);

    const topic = `room-invites:${instanceId}`;
    let channel: ReturnType<typeof supabase.channel> | null = null;
    try {
      channel = supabase
        .channel(topic)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "room_invites" },
          refresh,
        )
        .subscribe();
    } catch {
      channel = null;
    }

    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      if (channel) void supabase.removeChannel(channel);
    };
  }, [instanceId, load, supabase]);

  async function accept(inv: Invite) {
    if (busyId) return;
    setBusyId(inv.id);
    const { data, error } = await supabase.rpc("accept_room_invite", {
      p_invite: inv.id,
    });
    setBusyId(null);
    if (error) return;
    setInvites((prev) => prev.filter((i) => i.id !== inv.id));
    if (typeof data === "string") router.push(`/rooms/${data}`);
    else void load();
  }

  async function decline(inv: Invite) {
    if (busyId) return;
    setBusyId(inv.id);
    await supabase.rpc("decline_room_invite", { p_invite: inv.id });
    setBusyId(null);
    setInvites((prev) => prev.filter((i) => i.id !== inv.id));
  }

  if (invites.length === 0) return null;

  return (
    <div
      className={`space-y-2 ${
        dark ? "px-2 pb-2" : "border-b border-line px-3 py-2"
      }`}
    >
      {!dark && (
        <p className="text-[11px] font-semibold uppercase tracking-wide text-muted">
          Group invites
        </p>
      )}
      {invites.map((inv) => (
        <div
          key={inv.id}
          className={`rounded-xl px-3 py-2 ${
            dark
              ? "bg-white/8 text-white"
              : "border border-line bg-paper text-ink"
          }`}
        >
          <p className={`text-[13px] font-semibold ${dark ? "text-white" : ""}`}>
            {inv.room_name}
          </p>
          <p
            className={`mt-0.5 text-[12px] ${
              dark ? "text-white/60" : "text-muted"
            }`}
          >
            Invited by {inv.invited_by_name}
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              disabled={busyId === inv.id}
              onClick={() => void accept(inv)}
              className="h-8 flex-1 rounded-lg bg-brand-600 text-[12px] font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
            >
              Accept
            </button>
            <button
              type="button"
              disabled={busyId === inv.id}
              onClick={() => void decline(inv)}
              className={`h-8 flex-1 rounded-lg text-[12px] font-semibold disabled:opacity-50 ${
                dark
                  ? "bg-white/10 text-white hover:bg-white/15"
                  : "bg-mist text-ink hover:bg-line"
              }`}
            >
              Decline
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
