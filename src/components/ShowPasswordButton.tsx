"use client";

import { useEffect, useRef, useState, useActionState } from "react";
import { Modal, useModal } from "@/components/Modal";
import { Button } from "@/components/ui/Button";
import { Input, Label } from "@/components/ui/Field";
import {
  revealUserPassword,
  type RevealPasswordState,
} from "@/app/actions/admin";

/**
 * Reveal a vaulted password after the viewer re-enters their own login.
 * Hidden by default; auto-hides after revealSeconds (server default 30).
 */
export function ShowPasswordButton({
  userId,
  name,
  hasVault,
}: {
  userId: string;
  name: string;
  /** False when no encrypted copy exists yet — prompt to reset first. */
  hasVault: boolean;
}) {
  const { open, openModal, closeModal } = useModal();
  const [state, action, pending] = useActionState(revealUserPassword, {});
  const [visible, setVisible] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const seenRef = useRef<RevealPasswordState>({});

  useEffect(() => {
    if (state === seenRef.current) return;
    seenRef.current = state;
    if (state.password) {
      setVisible(true);
      setSecondsLeft(state.revealSeconds ?? 30);
    }
  }, [state]);

  useEffect(() => {
    if (!visible) return;
    timerRef.current = setInterval(() => {
      setSecondsLeft((s) => {
        if (s <= 1) {
          setVisible(false);
          return 0;
        }
        return s - 1;
      });
    }, 1000);
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [visible]);

  function finish() {
    setVisible(false);
    setSecondsLeft(0);
    closeModal();
  }

  return (
    <>
      <button
        type="button"
        onClick={() => openModal()}
        className="font-medium text-desk-accent-text hover:underline"
      >
        Show password
      </button>
      <Modal title={`Password — ${name}`} open={open} onClose={finish}>
        {!hasVault ? (
          <div className="space-y-3">
            <p className="text-sm text-muted">
              No recoverable password is stored yet (this account predates the
              vault). It will be saved automatically the next time they sign
              in — or use{" "}
              <span className="font-medium text-ink">Reset password</span> now
              if you need it sooner.
            </p>
            <Button type="button" onClick={finish} className="w-full">
              Close
            </Button>
          </div>
        ) : visible && state.password ? (
          <div className="space-y-4">
            <p className="rounded-md bg-amber-50 px-3 py-2 text-[13px] text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
              This password is confidential. Only use it for covering this
              user&apos;s account.
            </p>
            <div className="flex items-center gap-2">
              <input
                readOnly
                value={state.password}
                onFocus={(e) => e.target.select()}
                className="min-w-0 flex-1 rounded-md border border-line bg-paper px-2.5 py-2 font-mono text-sm text-ink"
                aria-label="Password"
              />
              <button
                type="button"
                onClick={() =>
                  void navigator.clipboard?.writeText(state.password ?? "")
                }
                className="shrink-0 rounded-md bg-brand-600 px-3 py-2 text-xs font-medium text-white"
              >
                Copy
              </button>
            </div>
            <p className="text-xs text-muted">
              Hides in {secondsLeft}s
            </p>
            <Button type="button" onClick={finish} className="w-full">
              Hide now
            </Button>
          </div>
        ) : (
          <form action={action} className="space-y-4">
            <input type="hidden" name="user_id" value={userId} />
            <p className="text-sm text-muted">
              Re-enter <span className="font-medium text-ink">your</span>{" "}
              password to reveal the login for{" "}
              <span className="font-medium text-ink">{name}</span>.
            </p>
            {state.error && (
              <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
                {state.error}
              </p>
            )}
            <div>
              <Label htmlFor={`confirm-pw-${userId}`}>Your password</Label>
              <Input
                id={`confirm-pw-${userId}`}
                name="confirm_password"
                type="password"
                autoComplete="current-password"
                required
              />
            </div>
            <p className="text-xs text-muted">•••••••• — shown for 30 seconds</p>
            <Button type="submit" disabled={pending} className="w-full">
              {pending ? "Checking…" : "Reveal password"}
            </Button>
          </form>
        )}
      </Modal>
    </>
  );
}
