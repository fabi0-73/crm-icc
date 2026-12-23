"use client";

import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { Avatar } from "@/components/Avatar";
import { matchesName, publicDisplayName } from "@/lib/display-name";
import { Input } from "@/components/uikit/input";
import { createClient } from "@/lib/supabase/client";
import { useCall } from "@/components/call/CallProvider";

type Member = {
  id: string;
  full_name: string;
  public_name: string | null;
  role: string;
};

/**
 * Admins and managers: every person in the group this call belongs to,
 * split into who is sharing their screen right now and who is missing.
 * Someone in the call with no share on still counts as missing, with a
 * note saying so. Admins and managers are the watchers, not the watched,
 * so they are left out of both lists.
 */
export function ScreenshareRoster({ onClose }: { onClose: () => void }) {
  const { call, groupPeers } = useCall();
  const supabase = useMemo(() => createClient(), []);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [query, setQuery] = useState("");

  const roomId = call?.roomId;

  useEffect(() => {
    if (!roomId) return;
    let cancelled = false;
    void (async () => {
      const { data: rows } = await supabase
        .from("room_members")
        .select("user_id")
        .eq("room_id", roomId);
      const ids = (rows ?? []).map((r: { user_id: string }) => r.user_id);
      if (cancelled) return;
      if (ids.length === 0) {
        setMembers([]);
        return;
      }
      const { data: people } = await supabase
        .from("profiles")
        .select("id, full_name, public_name, role")
        .in("id", ids)
        .eq("is_active", true)
        .not("role", "in", "(admin,manager)")
        .order("full_name");
      if (!cancelled) setMembers((people ?? []) as Member[]);
    })();
    return () => {
      cancelled = true;
    };
  }, [roomId, supabase]);

  const peers = new Map(groupPeers.map((p) => [p.id, p]));
  const byName = (a: Member, b: Member) =>
    publicDisplayName(a).localeCompare(publicDisplayName(b), undefined, {
      sensitivity: "base",
    });
  const named = (members ?? []).filter((m) => matchesName(m, query));
  const present = named.filter((m) => peers.get(m.id)?.sharing).sort(byName);
  const missing = named.filter((m) => !peers.get(m.id)?.sharing).sort(byName);
  const searching = query.trim().length > 0;

  return (
    <div className="absolute inset-y-0 right-0 z-20 flex w-full max-w-sm flex-col border-l border-white/10 bg-ink-soft/95 backdrop-blur">
      <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
        <p className="text-[15px] font-semibold text-white">
          {call?.peerName ? `${call.peerName} · screenshare` : "Screenshare"}
        </p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close screenshare list"
          className="rounded-full p-1.5 text-white/70 hover:bg-white/10 hover:text-white"
        >
          <X className="size-5" />
        </button>
      </div>

      <div className="border-b border-white/10 px-4 py-2">
        <Input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search who is sharing"
          aria-label="Search who is sharing"
          className="h-9 border-white/15 bg-white/10 text-[14px] text-white placeholder:text-white/40"
        />
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {members === null ? (
          <p className="px-2 py-4 text-center text-[13px] text-white/50">Loading…</p>
        ) : (
          <>
            <Section title={`In the screenshare (${present.length})`} tone="in">
              {present.map((m) => (
                <Row key={m.id} member={m} />
              ))}
              {present.length === 0 && (
                <Empty>
                  {searching ? "No one sharing matches that name." : "Nobody is sharing yet."}
                </Empty>
              )}
            </Section>
            <Section title={`Missing (${missing.length})`} tone="out">
              {missing.map((m) => (
                <Row
                  key={m.id}
                  member={m}
                  note={peers.has(m.id) ? "In the call, screen not shared" : undefined}
                />
              ))}
              {missing.length === 0 && (
                <Empty>
                  {searching ? "No one missing matches that name." : "Everyone is in."}
                </Empty>
              )}
            </Section>
          </>
        )}
      </div>
    </div>
  );
}

function Section({
  title,
  tone,
  children,
}: {
  title: string;
  tone: "in" | "out";
  children: React.ReactNode;
}) {
  return (
    <div className="pb-3">
      <p
        className={`flex items-center gap-2 px-2 pb-1 pt-2 text-[12px] font-semibold ${
          tone === "in" ? "text-emerald-300" : "text-red-300"
        }`}
      >
        <span
          className={`size-2 rounded-full ${tone === "in" ? "bg-emerald-400" : "bg-red-400"}`}
          aria-hidden
        />
        {title}
      </p>
      <ul className="space-y-0.5">{children}</ul>
    </div>
  );
}

function Row({ member, note }: { member: Member; note?: string }) {
  const name = publicDisplayName(member);
  return (
    <li className="flex items-center gap-3 rounded-lg px-2 py-2">
      <Avatar name={name} size="sm" userId={member.id} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[14px] text-white">{name}</p>
        {note && <p className="truncate text-[12px] text-white/50">{note}</p>}
      </div>
    </li>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <li className="px-2 py-2 text-[13px] text-white/50">{children}</li>;
}
