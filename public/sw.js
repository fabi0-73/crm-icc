/*
 * ICC Desk service worker — PWA shell + Web Push.
 *
 * Critical for iOS: EVERY push event MUST call showNotification().
 *
 * Never intercept /_next/* — caching hashed chunks caused USA/Electron
 * ChunkLoadError glitches after deploys. On activate we wipe every old
 * Cache Storage entry and ask open pages to reload once.
 *
 * Navigation: never treat a single failed fetch as "offline". Retry the
 * document request, then probe /api/version (same origin backend). Only
 * after those fail do we serve offline.html.
 */

const CACHE_VERSION = "icc-desk-pwa-v12";
const PRECACHE = [
  "/offline.html",
  "/icons/icon-192.png",
  "/icons/icon-96.png",
];

const CALL_NOTIFICATION_TTL_MS = 65000;
const NAV_RETRY_ATTEMPTS = 3;
const NAV_RETRY_BASE_MS = 400;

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
  if (path === "/offline.html") return true;
  if (path === "/sw.js") return true;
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorDetail(err) {
  if (!err) return { type: "unknown", message: "unknown error" };
  return {
    type: err.name || "Error",
    message: String(err.message || err),
  };
}

/** Network-only fetch with short retries (no Cache Storage). */
async function fetchNetworkWithRetry(request, attempts, baseMs) {
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const req =
        i === 0
          ? request
          : new Request(request, { cache: "no-store" });
      const res = await fetch(req);
      return { ok: true, response: res, error: null, attempt: i + 1 };
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await sleep(baseMs * Math.pow(2, i));
      }
    }
  }
  return { ok: false, response: null, error: lastErr, attempt: attempts };
}

/** Same-origin backend probe — must not use Cache Storage. */
async function probeBackend() {
  const url = absoluteUrl("/api/version");
  try {
    const res = await fetch(url, {
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    return {
      url,
      ok: res.ok,
      status: res.status,
      error: res.ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    const detail = errorDetail(err);
    return {
      url,
      ok: false,
      status: 0,
      error: `${detail.type}: ${detail.message}`,
    };
  }
}

async function offlineFallbackResponse(navUrl, fail) {
  const params = new URLSearchParams();
  params.set("src", "sw-navigate");
  if (navUrl) params.set("url", String(navUrl).slice(0, 300));
  if (fail && fail.error) {
    const detail = errorDetail(fail.error);
    params.set("err", `${detail.type}: ${detail.message}`.slice(0, 300));
  }
  if (fail && fail.probe) {
    params.set("probe", String(fail.probe.url || "").slice(0, 200));
    params.set("probeStatus", String(fail.probe.status ?? 0));
    if (fail.probe.error) {
      params.set("probeErr", String(fail.probe.error).slice(0, 300));
    }
  }
  params.set("t", String(Date.now()));

  try {
    const cache = await caches.open(CACHE_VERSION);
    let cached = await cache.match("/offline.html");
    if (!cached) {
      try {
        const fresh = await fetch("/offline.html", { cache: "no-store" });
        if (fresh && fresh.ok) {
          await cache.put("/offline.html", fresh.clone());
          cached = fresh;
        }
      } catch (_) {
        /* ignore */
      }
    }
    if (cached) {
      // Rewrite to /offline.html?... so Retry/diagnostics run as a real page
      // URL and are not themselves intercepted as a failed navigation.
      return Response.redirect(
        absoluteUrl(`/offline.html?${params.toString()}`),
        302,
      );
    }
  } catch (_) {
    /* fall through */
  }

  return new Response("You are offline.", {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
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
        const nav = await fetchNetworkWithRetry(
          request,
          NAV_RETRY_ATTEMPTS,
          NAV_RETRY_BASE_MS,
        );
        if (nav.ok && nav.response) return nav.response;

        // Document fetch failed — check the real backend before declaring
        // offline (some networks break one path but not /api/version).
        const probe = await probeBackend();
        if (probe.ok) {
          const again = await fetchNetworkWithRetry(
            new Request(request, { cache: "no-store" }),
            2,
            NAV_RETRY_BASE_MS,
          );
          if (again.ok && again.response) return again.response;
          // Backend is up but HTML still failed — send them home via network.
          try {
            const home = await fetch("/", { cache: "no-store", redirect: "follow" });
            if (home) return home;
          } catch (_) {
            /* fall through to offline with diagnostics */
          }
        }

        return offlineFallbackResponse(url.href, {
          error: nav.error,
          probe,
        });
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
      const notifUrl = absoluteUrl((data && data.url) || "/rooms");
      const icon = notificationIcon(data);
      const badge = notificationBadge(data);

      const options = {
        body,
        tag,
        icon,
        badge,
        // Avoid a huge logo banner on Android Chrome; icon/badge are enough.
        renotify: true,
        requireInteraction: isCall,
        vibrate: isCall ? [600, 250, 600, 250, 600] : [100, 50, 100],
        data: { url: notifUrl, type: isCall ? "call" : "message", icon, badge },
      };

      let visibleOnRoom = false;
      try {
        const windows = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        let targetPath = "/";
        try {
          targetPath = new URL(notifUrl).pathname;
        } catch (_) {
          /* ignore */
        }
        for (const client of windows) {
          try {
            client.postMessage({
              type: "icc-push",
              title,
              body,
              url: notifUrl,
              tag,
              call: isCall,
            });
          } catch (_) {
            /* ignore */
          }
          try {
            if (
              !isCall &&
              client.visibilityState === "visible" &&
              new URL(client.url).pathname === targetPath
            ) {
              visibleOnRoom = true;
            }
          } catch (_) {
            /* ignore */
          }
        }
      } catch (_) {
        /* ignore */
      }

      if (!visibleOnRoom) {
        await self.registration.showNotification(title, options);
      }

      if (isCall && tag) {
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
          const clientUrl = new URL(client.url);
          const path = clientUrl.pathname + clientUrl.search;
          const target = new URL(targetUrl);
          const targetPath = target.pathname + target.search;
          if (path === targetPath || client.url === targetUrl) {
            await client.focus();
            try {
              client.postMessage({ type: "icc-navigate", url: targetUrl });
            } catch (_) {
              /* ignore */
            }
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
          try {
            client.postMessage({ type: "icc-navigate", url: targetUrl });
          } catch (_) {
            /* ignore */
          }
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

self.addEventListener("message", (event) => {
  const data = event && event.data;
  if (!data || data.type !== "icc-offline-recheck") return;
  event.waitUntil(
    (async () => {
      const probe = await probeBackend();
      const source = event.source;
      if (source && "postMessage" in source) {
        try {
          source.postMessage({
            type: "icc-offline-recheck-result",
            probe,
          });
        } catch (_) {
          /* ignore */
        }
      }
    })(),
  );
});
