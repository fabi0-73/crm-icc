/*
 * ICC Desk service worker — PWA shell + Web Push.
 *
 * - Precaches the offline page only (not manifest/icons — packagers need those live).
 * - Navigations: network-first, fall back to /offline.html.
 * - API / auth / realtime traffic: network-only (never cached).
 * - push + notificationclick: closed-app notification behavior.
 */

const CACHE_VERSION = "icc-desk-pwa-v3";
const PRECACHE = ["/offline.html"];

/** How long a call notification may sit on a closed device before it expires. */
const CALL_NOTIFICATION_TTL_MS = 65000;

function shouldBypassCache(url) {
  if (url.origin !== self.location.origin) return true;
  const path = url.pathname;
  if (path.startsWith("/api/")) return true;
  if (path.startsWith("/sb/")) return true;
  if (path.startsWith("/lk/")) return true;
  if (path.startsWith("/auth/")) return true;
  if (path.startsWith("/_next/")) return true;
  // Never intercept manifest/icons — Windows/PWABuilder packaging must see live files.
  if (path === "/manifest.webmanifest" || path.startsWith("/icons/")) return true;
  return false;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      await cache.addAll(PRECACHE);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key !== CACHE_VERSION)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch (_) {
    return;
  }

  if (shouldBypassCache(url)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          return await fetch(request);
        } catch (_) {
          const cached = await caches.match("/offline.html");
          return (
            cached ||
            new Response("You are offline.", {
              status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            })
          );
        }
      })(),
    );
  }
});

self.addEventListener("push", (event) => {
  let data = {};
  if (event.data) {
    try {
      data = event.data.json();
    } catch (_) {
      try {
        data = { body: event.data.text() };
      } catch (_) {
        data = {};
      }
    }
  }

  const isCall = Boolean(data && data.type === "call");
  const title = (data && data.title) || "ICC Desk";
  const tag =
    (data && data.tag ? String(data.tag) : null) ||
    (isCall ? "call" : undefined);
  const options = {
    body: data && data.body ? String(data.body) : undefined,
    tag: tag,
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-96.png",
    renotify: isCall,
    requireInteraction: isCall,
    vibrate: isCall ? [600, 250, 600, 250, 600] : undefined,
    data: { url: (data && data.url) || "/", type: isCall ? "call" : "message" },
  };

  event.waitUntil(
    (async () => {
      try {
        const windows = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        if (windows.length > 0) return;
      } catch (_) {
        /* fall through and show */
      }

      await self.registration.showNotification(title, options);

      if (isCall) {
        await new Promise((resolve) =>
          setTimeout(resolve, CALL_NOTIFICATION_TTL_MS),
        );
        try {
          const open = await self.registration.getNotifications({ tag: tag });
          open.forEach((n) => n.close());
        } catch (_) {
          /* ignore */
        }
      }
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const targetUrl =
    (event.notification.data && event.notification.data.url) || "/";

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          try {
            const url = new URL(client.url);
            const path = url.pathname + url.search;
            if (path === targetUrl || client.url === targetUrl) {
              return client.focus();
            }
          } catch (_) {
            /* ignore malformed client URLs */
          }
        }
        if (clientList.length > 0) {
          const client = clientList[0];
          if ("navigate" in client && typeof client.navigate === "function") {
            return client.focus().then((focused) =>
              focused && "navigate" in focused
                ? focused.navigate(targetUrl)
                : focused,
            );
          }
          return client.focus();
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
        return undefined;
      }),
  );
});
