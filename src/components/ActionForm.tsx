"use client";

import { useActionState, useEffect, useRef } from "react";
import type { ActionState } from "@/app/actions/admin";

export function FormMessage({ state }: { state: ActionState }) {
  if (state.error) {
    return (
      <p className="rounded-[9px] border border-desk-danger/40 bg-desk-danger-soft px-3 py-2 text-sm text-desk-danger-text">
        {state.error}
      </p>
    );
  }
  if (state.success) {
    return (
      <p className="rounded-[9px] border border-desk-success-border bg-desk-success-bg px-3 py-2 text-sm text-desk-success">
        {state.success}
      </p>
    );
  }
  return null;
}

export function ActionForm({
  action,
  children,
  className,
  id,
  onResult,
}: {
  action: (prev: ActionState, formData: FormData) => Promise<ActionState>;
  children: React.ReactNode;
  className?: string;
  id?: string;
  /**
   * Fires once per submit with the action's result. Anything that must
   * outlive the form (one-time credentials, cleared selections) belongs
   * in the parent: a revalidating action remounts this component.
   */
  onResult?: (state: ActionState) => void;
}) {
  const [state, formAction, pending] = useActionState(action, {});
  const seenRef = useRef(state);
  const cbRef = useRef(onResult);
  cbRef.current = onResult;

  useEffect(() => {
    if (state === seenRef.current) return;
    seenRef.current = state;
    cbRef.current?.(state);
  }, [state]);

  return (
    <form id={id} action={formAction} className={className}>
      <FormMessage state={state} />
      <fieldset disabled={pending} className="contents">
        {children}
      </fieldset>
    </form>
  );
}
