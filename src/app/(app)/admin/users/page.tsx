import Link from "next/link";
import { Suspense } from "react";
import { requireRole } from "@/lib/auth";
import { hasAdminPowers } from "@/lib/roles";
import { createServiceClient } from "@/lib/supabase/server";
import { emailToUsername } from "@/lib/username";
import {
  canResetUserPassword,
  canViewUserPassword,
  listVaultFlags,
} from "@/lib/password-vault";
import { NewUserButton } from "@/components/NewUserButton";
import { ResetPasswordButton } from "@/components/ResetPasswordButton";
import { ShowPasswordButton } from "@/components/ShowPasswordButton";
import { RenameUserButton } from "@/components/RenameUserButton";
import { DeleteUserButton } from "@/components/DeleteUserButton";
import { ArchiveUserButton } from "@/components/ArchiveUserButton";
import { NameFilter } from "@/components/NameFilter";
import { ActionForm } from "@/components/ActionForm";
import { finishAccountDeletion, reactivateUser } from "@/app/actions/admin";
import { PageHeader } from "@/components/ui/PageHeader";
import { Avatar } from "@/components/Avatar";
import type { Role } from "@/lib/types";

type WorkStatus = {
  user_id: string;
  status: string;
  working_minutes: number;
  break_minutes: number;
};

function formatMins(n: number) {
  const v = Math.max(0, Math.floor(n || 0));
  if (v < 60) return `${v}m`;
  const h = Math.floor(v / 60);
  const m = v % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

function roleLabel(role: string) {
  if (role === "under_agent") return "Under agent";
  if (role === "owner") return "Owner";
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function workMeta(s: WorkStatus | undefined) {
  if (!s) return null;
  if (s.status === "working") return `${formatMins(s.working_minutes)} worked`;
  if (s.status === "break") return `Break · ${formatMins(s.break_minutes)}`;
  return "Off Work";
}

/** id → username, from the auth emails. Empty map if the service key is absent. */
async function loadUsernames(): Promise<Map<string, string>> {
  try {
    const service = createServiceClient();
    const { data } = await service.auth.admin.listUsers({
      page: 1,
      perPage: 1000,
    });
    return new Map(
      (data?.users ?? []).map((u) => [u.id, emailToUsername(u.email ?? "")]),
    );
  } catch {
    return new Map();
  }
}

const STATUS_FILTERS = [
  { key: "active", label: "Active" },
  { key: "inactive", label: "Inactive" },
  { key: "all", label: "All" },
] as const;

type StatusFilter = (typeof STATUS_FILTERS)[number]["key"];

function listHref(status: StatusFilter, q: string) {
  const params = new URLSearchParams();
  if (status !== "active") params.set("status", status);
  if (q) params.set("q", q);
  const qs = params.toString();
  return qs ? `/admin/users?${qs}` : "/admin/users";
}

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; q?: string }>;
}) {
  // Managers reach this page to create assistants, and may delete
  // assistants (and only assistants). Everything else is admin-only.
  const { supabase, profile: self } = await requireRole(["admin", "manager"]);
  const isAdmin = hasAdminPowers(self.role);
  const requested = await searchParams;
  const status: StatusFilter =
    requested.status === "inactive" || requested.status === "all"
      ? requested.status
      : "active";
  const q = requested.q?.trim().toLowerCase() ?? "";

  const [{ data: users, error }, usernames, statusRes] = await Promise.all([
    supabase
      .from("profiles")
      .select(
        "id, full_name, public_name, role, is_active, created_at, deletion_requested_at, deletion_completed_at",
      )
      .order("full_name"),
    loadUsernames(),
    supabase.rpc("list_assistant_statuses"),
  ]);
  const workById = new Map(
    ((statusRes.data ?? []) as WorkStatus[]).map((s) => [s.user_id, s]),
  );

  if (error) {
    return (
      <div className="p-6 text-sm text-red-600 dark:text-red-400">{error.message}</div>
    );
  }

  const all = (users ?? []) as Array<
    NonNullable<typeof users>[number] & {
      deletion_requested_at: string | null;
      deletion_completed_at: string | null;
    }
  >;

  // Flags only — never ciphertext — for Show password availability.
  let vaultFlags = new Set<string>();
  try {
    vaultFlags = await listVaultFlags(
      createServiceClient(),
      all.map((u) => u.id),
    );
  } catch {
    vaultFlags = new Set();
  }

  const matched = q
    ? all.filter((u) => {
        const hay = [
          u.full_name,
          u.public_name,
          usernames.get(u.id),
          u.role,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      })
    : all;
  const counts: Record<StatusFilter, number> = {
    active: matched.filter((u) => u.is_active).length,
    inactive: matched.filter((u) => !u.is_active).length,
    all: matched.length,
  };
  // A finished deletion keeps the profile so old messages still show the
  // name. Those rows, and ordinary archives, sit under Inactive.
  const shown = matched.filter((u) =>
    status === "all" ? true : status === "inactive" ? !u.is_active : u.is_active,
  );

  return (
    <div className="h-full overflow-y-auto bg-desk-page">
      <PageHeader title="Users" actions={<NewUserButton actorRole={self.role} />} />
      <div className="flex flex-wrap items-center gap-2 border-b border-desk-border bg-desk-page px-4 py-2.5">
        {STATUS_FILTERS.map((f) => {
          const selected = status === f.key;
          return (
            <Link
              key={f.key}
              href={listHref(f.key, q)}
              className={`flex h-9 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold ${
                selected
                  ? "bg-desk-accent text-desk-on-accent"
                  : "border border-desk-strong text-desk-secondary hover:text-desk-text"
              }`}
              aria-current={selected ? "page" : undefined}
            >
              {f.label}
              <span
                className={`rounded-full px-1.5 text-[11px] font-bold tabular-nums ${
                  selected
                    ? "bg-desk-on-accent/15 text-desk-on-accent"
                    : "bg-desk-alt text-desk-muted"
                }`}
              >
                {counts[f.key]}
              </span>
            </Link>
          );
        })}
        <div className="ml-auto w-full sm:w-auto">
          <Suspense fallback={<div className="h-8 sm:w-56" />}>
            <NameFilter placeholder="Filter users" />
          </Suspense>
        </div>
      </div>

      <ul className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((u) => {
          const username = u.deletion_completed_at
            ? "removed"
            : (usernames.get(u.id) ?? "—");
          const work = u.role === "assistant" ? workMeta(workById.get(u.id)) : null;
          const statusText = u.is_active
            ? "Active"
            : u.deletion_completed_at
              ? "Deleted"
              : u.deletion_requested_at
                ? "Deletion requested"
                : "Archived";

          const primaryAction = (() => {
            if (isAdmin) {
              if (u.deletion_completed_at) {
                return (
                  <span className="text-[12px] text-desk-muted">Login removed</span>
                );
              }
              if (u.id === self.id) {
                return <span className="text-[12px] text-desk-muted">You</span>;
              }
              if (u.deletion_requested_at) {
                return (
                  <ActionForm action={finishAccountDeletion}>
                    <input type="hidden" name="user_id" value={u.id} />
                    <button
                      type="submit"
                      className="inline-flex h-8 items-center rounded-md border border-red-200 px-2.5 text-[13px] font-medium text-red-700 hover:bg-red-50 dark:border-red-900/50 dark:text-red-300 dark:hover:bg-red-950/40"
                    >
                      Finish deletion
                    </button>
                  </ActionForm>
                );
              }
              if (u.role === "agent") {
                return (
                  <span className="text-[12px] text-desk-muted">Manage on Agents</span>
                );
              }
              if (u.is_active) {
                return <ArchiveUserButton userId={u.id} name={u.full_name} />;
              }
              return (
                <ActionForm action={reactivateUser}>
                  <input type="hidden" name="user_id" value={u.id} />
                  <button
                    type="submit"
                    className="inline-flex h-8 items-center rounded-md border border-desk-accent-border px-2.5 text-[13px] font-medium text-desk-accent-text hover:bg-desk-accent-soft"
                  >
                    Reactivate
                  </button>
                </ActionForm>
              );
            }
            if (
              u.role === "assistant" &&
              u.id !== self.id &&
              !u.deletion_requested_at
            ) {
              return <DeleteUserButton userId={u.id} name={u.full_name} />;
            }
            if (u.deletion_requested_at && !u.deletion_completed_at) {
              return (
                <span className="text-[12px] text-desk-muted">Waiting for an admin</span>
              );
            }
            return <span className="text-[12px] text-desk-muted">—</span>;
          })();

          return (
            <li
              key={u.id}
              className="flex items-center gap-3 rounded-[12px] border border-desk-border bg-desk-panel p-3.5"
            >
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <Avatar name={u.full_name} userId={u.id} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-semibold text-desk-text">
                    {u.full_name}
                  </p>
                  {u.public_name?.trim() &&
                    u.public_name.trim() !== u.full_name && (
                      <p className="truncate text-[11px] text-desk-muted">
                        Shows as {u.public_name.trim()}
                      </p>
                    )}
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-desk-muted">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          u.is_active ? "bg-emerald-500" : "bg-line-strong"
                        }`}
                      />
                      {statusText}
                    </span>
                    <span>
                      {roleLabel(u.role)}
                      <span className="text-desk-faint"> · </span>
                      <span className="font-mono">{username}</span>
                    </span>
                    {work && <span className="tabular-nums">{work}</span>}
                  </div>
                  {u.id !== self.id &&
                    !u.deletion_completed_at &&
                    (isAdmin ||
                      (u.role === "assistant" &&
                        canViewUserPassword(self.role, u.role as Role))) && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
                        {!u.deletion_requested_at && (
                          <>
                            {canViewUserPassword(
                              self.role,
                              u.role as Role,
                            ) && (
                              <ShowPasswordButton
                                userId={u.id}
                                name={u.full_name}
                                hasVault={vaultFlags.has(u.id)}
                              />
                            )}
                            {canResetUserPassword(
                              self.role,
                              u.role as Role,
                            ) && (
                              <ResetPasswordButton
                                userId={u.id}
                                name={u.full_name}
                              />
                            )}
                            {isAdmin && (
                              <>
                                <RenameUserButton
                                  userId={u.id}
                                  name={u.full_name}
                                />
                                <DeleteUserButton
                                  userId={u.id}
                                  name={u.full_name}
                                  variant="link"
                                />
                              </>
                            )}
                          </>
                        )}
                        {isAdmin &&
                          u.deletion_requested_at &&
                          !u.deletion_completed_at && (
                            <ActionForm action={reactivateUser}>
                              <input type="hidden" name="user_id" value={u.id} />
                              <input
                                type="hidden"
                                name="intent"
                                value="cancel-deletion"
                              />
                              <button
                                type="submit"
                                className="font-medium text-desk-accent-text hover:underline"
                              >
                                Cancel deletion
                              </button>
                            </ActionForm>
                          )}
                      </div>
                    )}
                </div>
              </div>
              <div className="shrink-0">{primaryAction}</div>
            </li>
          );
        })}
        {shown.length === 0 && (
          <li className="col-span-full px-2 py-10 text-center text-sm text-desk-muted">
            {q
              ? "No accounts match that filter."
              : status === "inactive"
                ? "No inactive accounts."
                : "No accounts."}
          </li>
        )}
      </ul>
    </div>
  );
}
