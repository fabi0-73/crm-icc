"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Modal, useModal } from "@/components/Modal";
import { createGroup } from "@/app/actions/rooms";
import { createClient } from "@/lib/supabase/client";
import { uploadGroupAvatar } from "@/lib/avatars";
import { Avatar } from "@/components/Avatar";
import { publicDisplayName } from "@/lib/display-name";
import { Button } from "@/components/ui/Button";
import { Input, Label } from "@/components/ui/Field";
import { PlusIcon } from "@/components/icons";
import type { Profile } from "@/lib/types";

export function NewGroupButton({
  compact = false,
  dark = false,
  big = false,
}: {
  compact?: boolean;
  dark?: boolean;
  /** 40px round trigger for the mobile header. */
  big?: boolean;
}) {
  const { open, openModal, closeModal } = useModal();
  const router = useRouter();
  const [staff, setStaff] = useState<
    Pick<Profile, "id" | "full_name" | "public_name" | "role">[]
  >([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    const supabase = createClient();
    // Invites cannot go to managers, admins, or owners — only peers.
    void (async () => {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      const { data } = await supabase
        .from("profiles")
        .select("id, full_name, public_name, role")
        .eq("is_active", true)
        .in("role", ["assistant", "under_agent", "leader"])
        .order("full_name");
      setStaff(
        ((data ?? []) as typeof staff).filter((p) => p.id !== user?.id),
      );
    })();
  }, [open]);

  function reset() {
    setSelected([]);
    setName("");
    setAvatarUrl(null);
    setError(null);
  }

  function toggle(id: string) {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function onPickAvatar(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // allow re-picking the same file
    if (!file) return;
    setUploading(true);
    setError(null);
    const res = await uploadGroupAvatar(file);
    setUploading(false);
    if (res.error || !res.url) {
      setError(res.error ?? "Could not upload the image.");
      return;
    }
    setAvatarUrl(res.url);
  }

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPending(true);
    setError(null);
    const fd = new FormData(e.currentTarget);
    fd.set("member_ids", selected.join(","));
    if (avatarUrl) fd.set("avatar_url", avatarUrl);
    const result = await createGroup(fd);
    setPending(false);
    if (result.error || !result.roomId) {
      setError(result.error ?? "Failed to create group");
      return;
    }
    closeModal();
    reset();
    router.push(`/rooms/${result.roomId}`);
  }

  return (
    <>
      {compact ? (
        <button
          type="button"
          onClick={openModal}
          className={
            big
              ? "flex h-10 w-10 items-center justify-center rounded-full border border-line bg-paper text-ink shadow-soft active:bg-mist"
              : `rounded-md p-1 ${
                  dark
                    ? "text-white/60 hover:bg-white/10 hover:text-white"
                    : "text-muted hover:bg-mist hover:text-ink"
                }`
          }
          aria-label="New group"
          title="New group"
        >
          <PlusIcon size={big ? 18 : 14} />
        </button>
      ) : (
        <Button size="sm" type="button" onClick={openModal}>
          New group
        </Button>
      )}
      <Modal
        title="New group"
        open={open}
        onClose={() => {
          closeModal();
          reset();
        }}
      >
        <form onSubmit={onSubmit} className="space-y-4">
          {error && (
            <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
              {error}
            </p>
          )}

          <div className="flex items-center gap-3">
            <Avatar name={name || "Group"} size="lg" src={avatarUrl} />
            <div className="min-w-0">
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={uploading}
                className="rounded-md border border-line px-3 py-1.5 text-sm font-medium text-ink hover:bg-mist disabled:opacity-50"
              >
                {uploading
                  ? "Uploading…"
                  : avatarUrl
                    ? "Change image"
                    : "Add image"}
              </button>
              {avatarUrl && (
                <button
                  type="button"
                  onClick={() => setAvatarUrl(null)}
                  className="ml-2 text-sm text-muted hover:text-ink"
                >
                  Remove
                </button>
              )}
              <p className="mt-1 text-[12px] text-muted">Optional · up to 2 MB</p>
            </div>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={onPickAvatar}
            />
          </div>

          <div>
            <Label htmlFor="group-name">Name</Label>
            <Input
              id="group-name"
              name="name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              autoComplete="off"
              required
            />
          </div>

          <div>
            <p className="mb-1.5 text-[13px] font-medium text-ink">Invite</p>
            <p className="mb-1.5 text-[12px] text-muted">
              They get an invite to accept. Managers, admins, and owners cannot
              be invited.
            </p>
            <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-line p-2">
              {staff.map((p) => (
                <li key={p.id}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm text-ink hover:bg-mist">
                    <input
                      type="checkbox"
                      checked={selected.includes(p.id)}
                      onChange={() => toggle(p.id)}
                    />
                    <span className="flex-1 text-ink">
                      {publicDisplayName(p)}
                    </span>
                    <span className="text-xs capitalize text-muted">
                      {p.role.replace("_", " ")}
                    </span>
                  </label>
                </li>
              ))}
              {staff.length === 0 && (
                <li className="px-2 py-1.5 text-sm text-muted">
                  No one available to invite yet.
                </li>
              )}
            </ul>
          </div>

          <Button type="submit" disabled={pending || uploading} className="w-full">
            {pending ? "Creating…" : "Create & send invites"}
          </Button>
        </form>
      </Modal>
    </>
  );
}
