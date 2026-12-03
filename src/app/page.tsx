import Link from "next/link";
import { LoginForm } from "@/components/LoginForm";
import { ClearBadge } from "@/components/ClearBadge";

/**
 * Bare "/" must return HTTP 200 with a real page (no redirect).
 * PWABuilder's Windows packager fails icon detection when the packaging
 * URL 307s away from the domain root.
 *
 * Logged-in visitors are sent to /rooms by middleware before this runs.
 */
export default function Home() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-hero px-4 py-10">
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
            ICC Desk
          </h1>
          <p className="mt-1 text-sm text-white/60">
            Your team&rsquo;s conversations, in one place.
          </p>
        </div>

        <div className="rounded-2xl border border-white/10 bg-paper p-6 shadow-lift">
          <LoginForm next="/rooms" />
        </div>

        <p className="mt-5 text-center text-sm text-white/50">
          Agent without an account?{" "}
          <Link href="/signup" className="font-medium text-white underline">
            Create one
          </Link>
        </p>
        <p className="mt-2 text-center text-sm text-white/50">
          Forgot your password? Ask an admin to reset it.
        </p>
      </div>

      <p className="mt-10 text-center text-[12px] text-white/45">
        International Consulting Center (ICC)
        <span className="mx-1.5">·</span>
        <Link href="/privacy" className="underline">
          Privacy policy
        </Link>
      </p>
    </div>
  );
}
