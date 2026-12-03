"use client";

import { useActionState, useState } from "react";
import { requestOwnAccountDeletion } from "@/app/actions/account";
import { FormMessage } from "@/components/ActionForm";

export function DeleteOwnAccount() {
  const [open, setOpen] = useState(false);
  const [state, action, pending] = useActionState(requestOwnAccountDeletion, {});

  return (
    <div className="rounded-2xl border border-line bg-paper p-4 shadow-xs">
      <h2 className="mb-1 text-[15px] font-semibold text-ink">Delete account</h2>
      <p className="text-[13px] text-muted">
        Closes your login immediately. An administrator then removes your
        password, phone number, and profile photo. Messages you already sent
        stay in the team rooms under your name.
      </p>

      {open ? (
        <form action={action} className="mt-4 space-y-3">
          <FormMessage state={state} />
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={pending}
              className="rounded-xl bg-red-600 px-4 py-2.5 text-[14px] font-medium text-white disabled:opacity-60"
            >
              {pending ? "Closing account…" : "Confirm deletion"}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => setOpen(false)}
              className="rounded-xl px-4 py-2.5 text-[14px] font-medium text-muted"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-4 text-[14px] font-medium text-red-600"
        >
          Delete account
        </button>
      )}
    </div>
  );
}
