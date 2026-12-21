import Link from "next/link";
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
import { ActionForm } from "@/components/ActionForm";
import {
  deactivateUser,
  finishAccountDeletion,
  reactivateUser,
} from "@/app/actions/admin";
import { PageHeader } from "@/components/ui/PageHeader";
import { Table, TBody, Td, Th, THead } from "@/components/ui/Table";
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

function workLabel(s: WorkStatus | undefined) {
  if (!s) return "—";
  const name =
    s.status === "working"
      ? "Working"
      : s.status === "break"
        ? "Break"
        : "Off Work";
  return `${name} · W ${formatMins(s.working_minutes)} · B ${formatMins(s.break_minutes)}`;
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

export default async function UsersPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  // Managers reach this page to create assistants, and may delete
  // assistants (and only assistants). Password show/reset follows ACL.
  const { supabase, profile: self } = await requireRole(["admin", "manager"]);
  const isAdmin = hasAdminPowers(self.role);
  const requested = (await searchParams).status;
  const status: StatusFilter =
    requested === "inactive" || requested === "all" ? requested : "active";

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
  const counts: Record<StatusFilter, number> = {
    active: all.filter((u) => u.is_active).length,
    inactive: all.filter((u) => !u.is_active).length,
    all: all.length,
  };
  // A finished deletion keeps the profile so old messages still show the
  // name. Those rows, and ordinary deactivations, sit under Inactive.
  const shown = all.filter((u) =>
    status === "all" ? true : status === "inactive" ? !u.is_active : u.is_active,
  );

  return (
    <div className="h-full overflow-y-auto">
      <PageHeader title="Users" actions={<NewUserButton actorRole={self.role} />} />
      <div className="flex gap-2 border-b border-line bg-paper px-4 py-2.5">
        {STATUS_FILTERS.map((f) => {
          const selected = status === f.key;
          return (
            <Link
              key={f.key}
              href={f.key === "active" ? "/admin/users" : `/admin/users?status=${f.key}`}
              className={`flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-medium ${
                selected ? "bg-brand-600 text-white" : "bg-secondary text-muted hover:text-ink"
              }`}
              aria-current={selected ? "page" : undefined}
            >
              {f.label}
              <span
                className={`rounded-full px-1.5 text-[11px] font-bold tabular-nums ${
                  selected ? "bg-white/20 text-white" : "bg-line text-muted"
                }`}
              >
                {counts[f.key]}
              </span>
            </Link>
          );
        })}
      </div>
      <Table>
        <THead>
          <Th>Name</Th>
          <Th>Username</Th>
          <Th>Role</Th>
              <Th>Work status</Th>
          <Th>Status</Th>
          <Th>Actions</Th>
        </THead>
        <TBody>
          {shown.map((u) => (
            <tr key={u.id}>
              <Td className="font-medium text-ink">
                {u.full_name}
                {/* The chat-facing name an assistant or agent picked. */}
                {u.public_name?.trim() && u.public_name.trim() !== u.full_name && (
                  <span className="block text-xs font-normal text-muted">
                    Shows as {u.public_name.trim()}
                  </span>
                )}
              </Td>
              <Td className="font-mono text-xs text-muted">
                {u.deletion_completed_at ? "removed" : (usernames.get(u.id) ?? "—")}
              </Td>
              <Td className="capitalize text-muted">{u.role === "under_agent" ? "under agent" : u.role === "owner" ? "owner" : u.role}</Td>
              <Td className="text-[12px] text-muted">
                {u.role === "assistant"
                  ? workLabel(workById.get(u.id))
                  : "—"}
              </Td>
              <Td>
                <span
                  className={`inline-flex items-center gap-1.5 ${
                    u.is_active ? "text-ink" : "text-muted"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      u.is_active ? "bg-emerald-500" : "bg-line-strong"
                    }`}
                  />
                  {u.is_active
                    ? "Active"
                    : u.deletion_completed_at
                      ? "Deleted"
                      : u.deletion_requested_at
                        ? "Deletion requested"
                        : "Inactive"}
                </span>
              </Td>
              <Td>
                {isAdmin ? (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    {u.deletion_completed_at ? (
                      <span className="text-muted">Login removed</span>
                    ) : u.id === self.id ? (
                      <span className="text-muted">You</span>
                    ) : (
                      <>
                        {canViewUserPassword(self.role, u.role as Role) && (
                          <ShowPasswordButton
                            userId={u.id}
                            name={u.full_name}
                            hasVault={vaultFlags.has(u.id)}
                          />
                        )}
                        {canResetUserPassword(self.role, u.role as Role) && (
                          <ResetPasswordButton userId={u.id} name={u.full_name} />
                        )}
                        <RenameUserButton userId={u.id} name={u.full_name} />
                      </>
                    )}
                    {/* Agent accounts are archived from the Agents page —
                        flipping them here would leave agents.status and the
                        login state disagreeing. A deletion the person started
                        is finished here, and it does not erase their messages. */}
                    {u.deletion_completed_at ? null : u.deletion_requested_at &&
                      u.id !== self.id ? (
                      <ActionForm action={finishAccountDeletion}>
                        <input type="hidden" name="user_id" value={u.id} />
                        <button
                          type="submit"
                          className="font-medium text-red-600 hover:underline"
                        >
                          Finish deletion
                        </button>
                      </ActionForm>
                    ) : u.role === "agent" ? (
                      <span className="text-muted">Manage on Agents</span>
                    ) : u.id === self.id ? null : u.is_active ? (
                      <ActionForm action={deactivateUser}>
                        <input type="hidden" name="user_id" value={u.id} />
                        <button
                          type="submit"
                          className="font-medium text-red-600 hover:underline"
                        >
                          Deactivate
                        </button>
                      </ActionForm>
                    ) : (
                      <ActionForm action={reactivateUser}>
                        <input type="hidden" name="user_id" value={u.id} />
                        <button
                          type="submit"
                          className="font-medium text-brand-600 hover:underline"
                        >
                          Reactivate
                        </button>
                      </ActionForm>
                    )}
                    {u.deletion_requested_at &&
                      !u.deletion_completed_at &&
                      u.id !== self.id && (
                        <ActionForm action={reactivateUser}>
                          <input type="hidden" name="user_id" value={u.id} />
                          <input type="hidden" name="intent" value="cancel-deletion" />
                          <button
                            type="submit"
                            className="font-medium text-brand-600 hover:underline"
                          >
                            Cancel deletion
                          </button>
                        </ActionForm>
                      )}
                    {u.id !== self.id && !u.deletion_requested_at && (
                      <DeleteUserButton userId={u.id} name={u.full_name} />
                    )}
                  </div>
                ) : u.role === "assistant" &&
                  u.id !== self.id &&
                  !u.deletion_requested_at ? (
                  // Managers: show/reset assistant passwords + delete.
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                    <ShowPasswordButton
                      userId={u.id}
                      name={u.full_name}
                      hasVault={vaultFlags.has(u.id)}
                    />
                    <ResetPasswordButton userId={u.id} name={u.full_name} />
                    <DeleteUserButton userId={u.id} name={u.full_name} />
                  </div>
                ) : u.deletion_requested_at && !u.deletion_completed_at ? (
                  <span className="text-muted">Waiting for an admin</span>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </Td>
            </tr>
          ))}
          {shown.length === 0 && (
            <tr>
              <td colSpan={6} className="px-4 py-10 text-center text-sm text-muted">
                {status === "inactive" ? "No inactive accounts." : "No accounts."}
              </td>
            </tr>
          )}
        </TBody>
      </Table>
    </div>
  );
}
