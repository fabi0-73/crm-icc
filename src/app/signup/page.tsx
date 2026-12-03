import Link from "next/link";
import { CreateAccountForm } from "@/components/CreateAccountForm";
import { ClearBadge } from "@/components/ClearBadge";
import { KeyboardInsets } from "@/components/mobile/KeyboardInsets";
import { COMPANY_NAME, COMPANY_SHORT } from "@/lib/company";

export default function SignupPage() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-hero px-4 py-10">
      <KeyboardInsets />
      <ClearBadge />
      <div className="w-full max-w-sm">
        <div className="mb-7 flex flex-col items-center text-center">
          <div
            className="mb-4 flex h-14 w-14 items-center justify-center rounded-xl bg-brand-600 text-[20px] font-bold tracking-tight text-white"
            aria-hidden
          >
            ICC
          </div>
          <h1 className="text-[24px] font-semibold tracking-tight text-white">
            Create an account
          </h1>
          <p className="mt-1 text-sm text-white/60">
            For agents. Your chat opens with Enxhi Sulaj.
          </p>
        </div>

        <div className="rounded-2xl border border-white/25 bg-white p-6 shadow-lift dark:border-line-strong dark:bg-[#262a31]">
          <CreateAccountForm />
        </div>

        <p className="mt-5 text-center text-sm text-white/50">
          Already have an account?{" "}
          <Link href="/login" className="font-medium text-white underline">
            Sign in
          </Link>
        </p>
      </div>

      <p className="mt-10 text-center text-[12px] text-white/45">
        {COMPANY_NAME} ({COMPANY_SHORT})
        <span className="mx-1.5">·</span>
        <Link href="/privacy" className="underline">
          Privacy policy
        </Link>
      </p>
    </div>
  );
}
