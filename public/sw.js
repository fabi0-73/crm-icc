/*
 * ICC Desk service worker — PWA shell + Web Push.
 *
 * Critical for iOS: EVERY push event MUST call showNotification().
 * Returning early when a window is focused counts as a "silent push";
 * after a few of those, WebKit revokes the subscription and the iPhone
 * stops receiving alerts entirely.
 */

const CACHE_VERSION = "icc-desk-pwa-v5";
const PRECACHE = ["/offline.html"];

/** How long a call notification may sit before we clear it. */
const CALL_NOTIFICATION_TTL_MS = 65000;

function shouldBypassCache(url) {
  if (url.origin !== self.location.origin) return true;
  const path = url.pathname;
  if (path.startsWith("/api/")) return true;
  if (path.startsWith("/sb/")) return true;
  if (path.startsWith("/lk/")) return true;
  if (path.startsWith("/auth/")) return true;
  if (path.startsWith("/_next/")) return true;
  if (path === "/manifest.webmanifest" || path.startsWith("/icons/")) return true;
  return false;
}

function absoluteUrl(pathOrUrl) {
  try {
    return new URL(pathOrUrl || "/", self.location.origin).href;
  } catch (_) {
    return self.location.origin + "/";
  }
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
  event.waitUntil(
    (async () => {
      let data = {};
      try {
        if (event.data) {
          try {
            data = event.data.json();
          } catch (_) {
            data = { body: event.data.text() };
          }
        }
      } catch (_) {
        data = {};
      }

      const isCall = Boolean(data && data.type === "call");
      const title = (data && data.title) || "ICC Desk";
      const body =
        data && data.body
          ? String(data.body)
          : "New activity in ICC Desk";
      const tag =
        (data && data.tag ? String(data.tag) : null) ||
        (isCall ? "call" : "icc-desk");
      const url = absoluteUrl((data && data.url) || "/rooms");

      const options = {
        body,
        tag,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-96.png",
        renotify: true,
        requireInteraction: isCall,
        vibrate: isCall ? [600, 250, 600, 250, 600] : [100, 50, 100],
        data: { url, type: isCall ? "call" : "message" },
      };

      // Tell open pages to refresh UI — but NEVER skip showNotification.
      try {
        const windows = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        for (const client of windows) {
          try {
            client.postMessage({
              type: "icc-push",
              title,
              body,
              url,
              tag,
              call: isCall,
            });
          } catch (_) {
            /* ignore */
          }
        }
      } catch (_) {
        /* ignore */
      }

      // Required on every path for iOS / Safari Web Push.
      await self.registration.showNotification(title, options);

      if (isCall) {
        await new Promise((resolve) =>
          setTimeout(resolve, CALL_NOTIFICATION_TTL_MS),
        );
        try {
          const open = await self.registration.getNotifications({ tag });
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

  const targetUrl = absoluteUrl(
    (event.notification.data && event.notification.data.url) || "/rooms",
  );

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      for (const client of clientList) {
        try {
          const url = new URL(client.url);
          const path = url.pathname + url.search;
          const target = new URL(targetUrl);
          const targetPath = target.pathname + target.search;
          if (path === targetPath || client.url === targetUrl) {
            await client.focus();
            return;
          }
        } catch (_) {
          /* ignore */
        }
      }

      if (clientList.length > 0) {
        const client = clientList[0];
        try {
          await client.focus();
          if ("navigate" in client && typeof client.navigate === "function") {
            await client.navigate(targetUrl);
            return;
          }
        } catch (_) {
          /* fall through */
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});

// Some browsers fire this when the push endpoint rotates. iOS often does not,
// but handling it is harmless and helps Android/desktop keep working.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const windows = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        for (const client of windows) {
          client.postMessage({ type: "icc-pushsubscriptionchange" });
        }
      } catch (_) {
        /* ignore */
      }
    })(),
  );
});
