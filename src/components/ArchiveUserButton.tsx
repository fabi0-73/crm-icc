"use client";

import { ActionForm } from "@/components/ActionForm";
import { deactivateUser } from "@/app/actions/admin";

/** Locks the account the same way Deactivate did. Agents are archived from Agents. */
export function ArchiveUserButton({
  userId,
  name,
}: {
  userId: string;
  name: string;
}) {
  return (
    <ActionForm action={deactivateUser}>
      <input type="hidden" name="user_id" value={userId} />
      <button
        type="submit"
        onClick={(e) => {
          if (
            !window.confirm(
              `Archive ${name}? They will not be able to sign in.`,
            )
          ) {
            e.preventDefault();
          }
        }}
        className="inline-flex h-8 items-center rounded-md border border-red-200 px-2.5 text-[13px] font-medium text-red-700 hover:bg-red-50 dark:border-red-900/50 dark:text-red-300 dark:hover:bg-red-950/40"
      >
        Archive
      </button>
    </ActionForm>
  );
}
