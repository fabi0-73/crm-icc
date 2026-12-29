"use client";

import { useTransition, type ReactNode } from "react";
import { signOut } from "@/app/actions/auth";
import { clearThisDevicePushSubscription } from "@/lib/push/client";

/**
 * Signs out after clearing this browser's Web Push endpoint only (phone
 * sessions and their push rows stay intact).
 */
export function SignOutButton({
  className,
  children,
  "aria-label": ariaLabel,
  title,
}: {
  className?: string;
  children: ReactNode;
  "aria-label"?: string;
  title?: string;
}) {
  const [pending, startTransition] = useTransition();

  return (
    <button
      type="button"
      disabled={pending}
      aria-label={ariaLabel}
      title={title}
      className={className}
      onClick={() => {
        startTransition(async () => {
          await clearThisDevicePushSubscription();
          await signOut();
        });
      }}
    >
      {children}
    </button>
  );
}
