/**
 * Browser crashes, sent to the server log (journalctl -u crm-icc | grep
 * client-error). Before this, "Application error: a client-side exception"
 * on someone's laptop left nothing behind to trace.
 *
 * Fire-and-forget (sendBeacon survives the page being reloaded or closed),
 * at most a few per page, and the same message only once.
 */
const MAX_PER_PAGE = 5;
const sent = new Set<string>();

/**
 * What else was touching this page. Chrome's "Translate this page" swaps
 * text for <font> elements and marks <html> "translated-…"; extensions like
 * Grammarly add their own attributes. Either can make React's hydration
 * mismatch, or crash it outright (removeChild/insertBefore on a node that
 * is no longer where React left it).
 */
function environmentClues(): string {
  try {
    const html = document.documentElement;
    const body = document.body;
    const clues = [
      `tz=${Intl.DateTimeFormat().resolvedOptions().timeZone}`,
      `lang=${navigator.language}`,
      `htmlLang=${html.lang}`,
      /translated-(ltr|rtl)/.test(html.className) ? "TRANSLATED" : "",
      `font=${document.getElementsByTagName("font").length}`,
      body?.hasAttribute("data-gr-ext-installed") || body?.hasAttribute("data-new-gr-c-s-check-loaded")
        ? "grammarly"
        : "",
      `w=${window.innerWidth}`,
    ];
    return clues.filter(Boolean).join(" ");
  } catch {
    return "";
  }
}

export function isChunkLoadFailure(value: unknown): boolean {
  const msg =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.message
        : value && typeof value === "object" && "message" in value
          ? String((value as { message: unknown }).message)
          : String(value ?? "");
  return /Loading chunk|ChunkLoadError/i.test(msg);
}

/**
 * A deploy can leave this browser holding a failed copy of a page script
 * (Electron caches that failure). Pull the script again, drop the service
 * worker caches, and reload. At most twice per tab so a real outage cannot
 * spin forever.
 */
export async function recoverFromChunkError(error: unknown): Promise<void> {
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const urls = msg.match(/https?:\/\/[^\s)]+/g) ?? [];
  await Promise.all(
    urls.map((url) =>
      fetch(url, { cache: "reload", credentials: "same-origin" }).catch(() => undefined),
    ),
  );
  try {
    if ("serviceWorker" in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((reg) => reg.unregister()));
    }
  } catch {
    /* ignore */
  }
  try {
    if ("caches" in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
    }
  } catch {
    /* ignore */
  }
  const key = "icc:chunk-reload";
  let tries = 0;
  try {
    tries = Number(sessionStorage.getItem(key) || "0") || 0;
    if (tries >= 2) return;
    sessionStorage.setItem(key, String(tries + 1));
  } catch {
    return;
  }
  window.location.reload();
}

export function reportClientError(error: unknown, where: string) {
  if (typeof window === "undefined") return;
  const err =
    error instanceof Error
      ? error
      : new Error(typeof error === "string" ? error : JSON.stringify(error ?? null));
  const key = `${where}|${err.message}`;
  if (sent.has(key) || sent.size >= MAX_PER_PAGE) return;
  sent.add(key);
  const body = JSON.stringify({
    where,
    message: err.message.slice(0, 500),
    stack: (err.stack ?? "").slice(0, 2500),
    digest: (err as Error & { digest?: string }).digest,
    url: location.pathname,
    build: process.env.APP_BUILD_ID ?? null,
    ua: navigator.userAgent.slice(0, 200),
    memory:
      (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory
        ?.usedJSHeapSize ?? null,
    env: environmentClues(),
  });
  try {
    if (!navigator.sendBeacon?.("/api/client-error", new Blob([body], { type: "application/json" }))) {
      void fetch("/api/client-error", { method: "POST", body, keepalive: true }).catch(() => undefined);
    }
  } catch {
    /* reporting must never throw */
  }
}
