import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { sitePath } from "@/lib/site-url";

// Everything else needs a session. /auth/signout is deliberately NOT
// here: it runs with the (still valid) session it is about to clear.
const PUBLIC_PATHS = ["/login", "/privacy", "/signup"];

function hasSessionCookie(request: NextRequest) {
  return request.cookies
    .getAll()
    .some(
      (cookie) =>
        cookie.name.startsWith("sb-") || cookie.name.includes("auth-token"),
    );
}

function authCheckUnavailable(error: { message: string; status?: number; name?: string } | null) {
  if (!error) return false;
  if (error.name === "AuthRetryableFetchError") return true;
  const status = error.status ?? 0;
  return status >= 500 || status === 429;
}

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

function shouldNoStoreDocument(request: NextRequest): boolean {
  const { pathname } = request.nextUrl;
  if (pathname.startsWith("/api/")) return false;
  const dest = request.headers.get("sec-fetch-dest") ?? "";
  if (dest === "document") return true;
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/html");
}

function withNoStore(response: NextResponse): NextResponse {
  response.headers.set(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, max-age=0",
  );
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Expires", "0");
  return response;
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
  const noStoreDocument = shouldNoStoreDocument(request);

  if (!supabaseConfigured()) {
    if (pathname === "/login") {
      const next = NextResponse.next({ request });
      return noStoreDocument ? withNoStore(next) : next;
    }
    const redirect = redirectPublic(request, "/login?error=config");
    return noStoreDocument ? withNoStore(redirect) : redirect;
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
    error: authError,
  } = await supabase.auth.getUser();

  // A timed-out sign-in check is not a logout. Keep the cookies and let
  // the caller retry, so a short overload does not bounce people to login.
  if (
    !user &&
    !isPublic(pathname) &&
    pathname !== "/auth/signout" &&
    hasSessionCookie(request) &&
    authCheckUnavailable(authError)
  ) {
    const page = pathname.startsWith("/api/") || request.method !== "GET"
      ? "Sign-in check timed out. Try again."
      : '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3"><body style="background:#14171f;color:#e8ecf2;font-family:system-ui;display:grid;place-items:center;height:90vh">Reconnecting to ICC Desk…</body>';
    const unavailable = new NextResponse(page, {
      status: 503,
      headers: {
        "Retry-After": "3",
        "Cache-Control": "no-store",
        "Content-Type": page.startsWith("<") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
      },
    });
    response.cookies.getAll().forEach(({ name, value, ...options }) => {
      unavailable.cookies.set(name, value, options);
    });
    return unavailable;
  }

  // A refresh token the browser can no longer use must not stay in the
  // cookie jar, or every request retries the same failed refresh.
  if (
    !user &&
    authError &&
    /refresh token/i.test(authError.message)
  ) {
    for (const cookie of request.cookies.getAll()) {
      if (cookie.name.startsWith("sb-") || cookie.name.includes("auth-token")) {
        response.cookies.set(cookie.name, "", { path: "/", maxAge: 0 });
      }
    }
  }

  if (!user && !isPublic(pathname)) {
    // Background clock calls must not turn into a login page. A login
    // redirect here stored /api/clock-presence as the post-login path.
    if (pathname.startsWith("/api/")) {
      return NextResponse.json({ error: "signed out" }, { status: 401 });
    }
    const next = encodeURIComponent(pathname + request.nextUrl.search);
    const redirect = redirectWithCookies(request, `/login?next=${next}`, response);
    return noStoreDocument ? withNoStore(redirect) : redirect;
  }

  // Logged-in users landing on "/" , /login, or /signup go to rooms.
  // Anonymous "/" stays public (HTTP 200) — a 307 from the bare domain
  // breaks PWABuilder Windows packaging ("Failed to find any icons").
  if (
    user &&
    (pathname === "/login" || pathname === "/signup" || pathname === "/")
  ) {
    const redirect = redirectWithCookies(request, "/rooms", response);
    return noStoreDocument ? withNoStore(redirect) : redirect;
  }

  return noStoreDocument ? withNoStore(response) : response;
}
