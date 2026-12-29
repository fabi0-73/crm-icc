import { type NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/middleware";

export async function middleware(request: NextRequest) {
  return updateSession(request);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|b/|favicon.ico|manifest.webmanifest|sw\\.js|offline\\.html|fonts/emoji-|\\.well-known/|widgets/|api/version|api/client-error|.*\\.(?:svg|png|jpg|jpeg|gif|webp|json)$).*)",
  ],
};
