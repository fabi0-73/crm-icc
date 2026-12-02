/*
 * ICC Desk service worker — PWA shell + Web Push.
 *
 * Critical for iOS: EVERY push event MUST call showNotification().
 *
 * Never intercept /_next/* — caching hashed chunks caused USA/Electron
 * ChunkLoadError glitches after deploys. On activate we wipe every old
 * Cache Storage entry and ask open pages to reload once.
 */

const CACHE_VERSION = "icc-desk-pwa-v9";
const PRECACHE = [
  "/offline.html",
  "/icons/icon-192.png",
  "/icons/icon-96.png",
];

const CALL_NOTIFICATION_TTL_MS = 65000;

function shouldBypassCache(url) {
  if (url.origin !== self.location.origin) return true;
  const path = url.pathname;
  if (path.startsWith("/api/")) return true;
  if (path.startsWith("/sb/")) return true;
  if (path.startsWith("/lk/")) return true;
  if (path.startsWith("/auth/")) return true;
  if (path.startsWith("/_next/")) return true;
  if (path.startsWith("/b/")) return true; // assetPrefix build bust paths
  if (path === "/manifest.webmanifest") return true;
  return false;
}

function isIconAsset(url) {
  return url.pathname.startsWith("/icons/");
}

function absoluteUrl(pathOrUrl) {
  try {
    return new URL(pathOrUrl || "/", self.location.origin).href;
  } catch (_) {
    return self.location.origin + "/";
  }
}

function notificationIcon(data) {
  const fromPayload = data && (data.icon || data.badge);
  if (fromPayload) return absoluteUrl(String(fromPayload));
  return absoluteUrl("/icons/icon-192.png");
}

function notificationBadge(data) {
  const fromPayload = data && data.badge;
  if (fromPayload) return absoluteUrl(String(fromPayload));
  return absoluteUrl("/icons/icon-96.png");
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
      await Promise.all(keys.map((key) => caches.delete(key)));
      const cache = await caches.open(CACHE_VERSION);
      try {
        await cache.addAll(PRECACHE);
      } catch (_) {
        /* offline during activate — fine */
      }
      await self.clients.claim();
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      for (const client of windows) {
        try {
          client.postMessage({ type: "icc-sw-activated", version: CACHE_VERSION });
        } catch (_) {
          /* ignore */
        }
      }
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

  if (isIconAsset(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_VERSION);
        const cached = await cache.match(request);
        if (cached) return cached;
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) {
            try {
              await cache.put(request, fresh.clone());
            } catch (_) {
              /* ignore */
            }
          }
          return fresh;
        } catch (_) {
          return (
            cached ||
            new Response("", { status: 504, statusText: "offline" })
          );
        }
      })(),
    );
    return;
  }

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
      const icon = notificationIcon(data);
      const badge = notificationBadge(data);

      const options = {
        body,
        tag,
        icon,
        badge,
        image: icon,
        renotify: true,
        requireInteraction: isCall,
        vibrate: isCall ? [600, 250, 600, 250, 600] : [100, 50, 100],
        data: { url, type: isCall ? "call" : "message", icon, badge },
      };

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
