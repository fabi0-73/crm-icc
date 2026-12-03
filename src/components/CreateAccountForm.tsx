"use client";

import { useActionState } from "react";
import { signUpAgent } from "@/app/actions/signup";
import { AGENT_SIGNUP_CONTACT } from "@/lib/company";
import { USERNAME_HINT } from "@/lib/username";
import { Button } from "@/components/ui/Button";
import { Input, Label } from "@/components/ui/Field";

export function CreateAccountForm() {
  const [state, action, pending] = useActionState(signUpAgent, {});

  return (
    <form action={action} className="space-y-4">
      {state.error && (
        <p className="rounded-lg bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:bg-red-950/50 dark:text-red-300">
          {state.error}
        </p>
      )}

      <p className="rounded-lg bg-mist px-3.5 py-2.5 text-[13px] text-muted">
        Agent accounts only. After you create yours, your only chat is with{" "}
        {AGENT_SIGNUP_CONTACT.fullName}.
      </p>

      <div>
        <Label htmlFor="full_name">Full name</Label>
        <Input
          id="full_name"
          name="full_name"
          type="text"
          autoComplete="name"
          className="py-3 text-[16px]"
          required
          disabled={pending}
        />
      </div>

      <div>
        <Label htmlFor="username">Username</Label>
        <Input
          id="username"
          name="username"
          type="text"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="py-3 text-[16px]"
          required
          disabled={pending}
        />
        <p className="mt-1 text-[12px] text-muted">{USERNAME_HINT}</p>
      </div>

      <div>
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="new-password"
          className="py-3 text-[16px]"
          required
          minLength={8}
          disabled={pending}
        />
      </div>

      <div>
        <Label htmlFor="confirm">Confirm password</Label>
        <Input
          id="confirm"
          name="confirm"
          type="password"
          autoComplete="new-password"
          className="py-3 text-[16px]"
          required
          minLength={8}
          disabled={pending}
        />
      </div>

      <Button
        type="submit"
        disabled={pending}
        className="h-11 w-full rounded-xl text-[15px]"
      >
        {pending ? "Creating account…" : "Create account"}
      </Button>
    </form>
  );
}
