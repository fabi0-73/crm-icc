import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { sitePath } from "@/lib/site-url";

// Everything else needs a session. /auth/signout is deliberately NOT
// here: it runs with the (still valid) session it is about to clear.
const PUBLIC_PATHS = ["/login", "/privacy", "/signup"];

function isPublic(pathname: string) {
  // Bare "/" must be public too: PWABuilder's Windows packager loads the
  // site root and fails icon detection if that URL 307s to /login.
  if (pathname === "/") return true;
  return PUBLIC_PATHS.some(
    (p) => pathname === p || pathname.startsWith(`${p}/`),
  );
}

function supabaseConfigured() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "";
  return (
    url.length > 0 &&
    key.length > 0 &&
    !url.includes("YOUR-PROJECT-REF") &&
    key !== "your-anon-key"
  );
}

function redirectPublic(request: NextRequest, path: string) {
  return NextResponse.redirect(sitePath(path, request.headers));
}

// A fresh NextResponse.redirect drops Set-Cookie written by setAll.
// Copy name, value, and options (Path, HttpOnly, Secure, SameSite, Max-Age)
// so a refreshed session survives the redirect.
function redirectWithCookies(
  request: NextRequest,
  path: string,
  from: NextResponse,
) {
  const redirect = NextResponse.redirect(sitePath(path, request.headers));
  from.cookies.getAll().forEach(({ name, value, ...options }) => {
    redirect.cookies.set(name, value, options);
  });
  return redirect;
}

/**
 * Keep middleware light: refresh the session cookie and gate login only.
 * Role checks / agent redirects live in pages (RLS is the real enforcement).
 */
export async function updateSession(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (!supabaseConfigured()) {
    if (pathname === "/login") return NextResponse.next({ request });
    return redirectPublic(request, "/login?error=config");
  }

  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(
          cookiesToSet: {
            name: string;
            value: string;
            options?: Record<string, unknown>;
          }[],
        ) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user && !isPublic(pathname)) {
    const next = encodeURIComponent(pathname);
    return redirectWithCookies(request, `/login?next=${next}`, response);
  }

  // Logged-in users landing on "/" , /login, or /signup go to rooms.
  // Anonymous "/" stays public (HTTP 200) — a 307 from the bare domain
  // breaks PWABuilder Windows packaging ("Failed to find any icons").
  if (
    user &&
    (pathname === "/login" || pathname === "/signup" || pathname === "/")
  ) {
    return redirectWithCookies(request, "/rooms", response);
  }

  return response;
}
