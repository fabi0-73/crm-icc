import type { Metadata } from "next";
import Link from "next/link";
import { COMPANY_NAME, COMPANY_SHORT, SUPPORT_EMAIL } from "@/lib/company";

export const metadata: Metadata = {
  title: `Privacy policy — ${COMPANY_SHORT}`,
  description: `How ${COMPANY_NAME} (${COMPANY_SHORT}) handles information in ICC Desk.`,
};

export default function PrivacyPage() {
  return (
    <div className="min-h-dvh bg-mist text-ink">
      <article className="mx-auto w-full max-w-2xl px-5 py-10 pb-[max(2.5rem,env(safe-area-inset-bottom))]">
        <p className="text-[13px] font-medium text-muted">{COMPANY_SHORT}</p>
        <h1 className="mt-1 text-[28px] font-semibold tracking-tight">
          Privacy policy
        </h1>
        <p className="mt-2 text-[14px] text-muted">
          {COMPANY_NAME} ({COMPANY_SHORT}) · Effective 3 December 2026
        </p>

        <div className="mt-8 space-y-6 text-[15px] leading-relaxed">
          <p>
            ICC Desk is the private staff messaging app of {COMPANY_NAME}{" "}
            ({COMPANY_SHORT}). Staff accounts are created by an administrator.
            Agents may also create their own account; those accounts can chat
            only with the assigned contact. This policy describes what the app
            stores and who can see it.
          </p>

          <section>
            <h2 className="text-[17px] font-semibold">Information we store</h2>
            <ul className="mt-2 list-disc space-y-1.5 pl-5">
              <li>
                Account details: your name, username, password, role, and a
                phone number if an administrator added one. A profile photo,
                if you upload one.
              </li>
              <li>
                The messages, files, and links you send in conversations you
                belong to, and the time they were sent.
              </li>
              <li>
                Voice and video while you are on a call. ICC Desk does not
                store call recordings on its servers. If someone records a
                call, that file stays on their own computer.
              </li>
              <li>
                A notification subscription for each device where you turn
                alerts on, so the app can tell you about messages and calls.
              </li>
            </ul>
          </section>

          <section>
            <h2 className="text-[17px] font-semibold">Why we store it</h2>
            <p className="mt-2">
              We use this information to run the workspace: deliver messages
              and calls, show who is working, and let administrators manage
              accounts. We do not sell it, use it for advertising, or track
              you across other companies&rsquo; apps and websites.
            </p>
          </section>

          <section>
            <h2 className="text-[17px] font-semibold">Camera and microphone</h2>
            <p className="mt-2">
              ICC Desk asks for the camera and microphone only for voice and
              video calls you join. You can deny either permission in the
              phone&rsquo;s settings. Calls that need that permission will not
              start.
            </p>
          </section>

          <section>
            <h2 className="text-[17px] font-semibold">Who can see it</h2>
            <p className="mt-2">
              People in the same conversation can see what is sent there.
              Administrators and managers who operate the workspace can see
              accounts and conversation history their role allows.{" "}
              {COMPANY_NAME} keeps the servers that store this information.
            </p>
          </section>

          <section>
            <h2 className="text-[17px] font-semibold">Deleting your account</h2>
            <p className="mt-2">
              Open Your account in ICC Desk and choose Delete account. The app
              signs you out and turns the login off immediately. An
              administrator then removes the login, password, phone number,
              and profile photo. Messages you already sent stay in the team
              rooms under your name, because those rooms are{" "}
              {COMPANY_NAME}&rsquo;s work records.
            </p>
          </section>

          <section>
            <h2 className="text-[17px] font-semibold">Contact</h2>
            <p className="mt-2">
              {COMPANY_NAME} ({COMPANY_SHORT})
              <br />
              <a
                className="font-medium text-brand-600 underline"
                href={`mailto:${SUPPORT_EMAIL}`}
              >
                {SUPPORT_EMAIL}
              </a>
            </p>
          </section>
        </div>

        <p className="mt-10">
          <Link href="/" className="text-[14px] font-medium text-brand-600">
            ICC Desk
          </Link>
        </p>
      </article>
    </div>
  );
}
