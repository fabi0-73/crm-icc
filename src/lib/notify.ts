"use client";

/**
 * Desktop / mobile pop-up notifications via the Web Notifications API,
 * with a native Android path for the Capacitor ICC Desk app (WebView has
 * no Notification API, which previously showed as "Unavailable").
 */

type NotifyOptions = {
  title: string;
  body?: string;
  /** Collapses repeats (e.g. one tag per room or per call). */
  tag?: string;
  /** Focus/navigate here when the notification is clicked. */
  url?: string;
  /** Bypass the "only when not focused" guard (calls always alert). */
  force?: boolean;
};

type IccAndroidNotify = {
  notificationsState?: () => string;
  requestNotifications?: () => void;
  showNotification?: (title: string, body: string, tag: string) => void;
};

function androidNotify(): IccAndroidNotify | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { iccAndroid?: IccAndroidNotify }).iccAndroid || null;
}

function isCapacitorAndroid(): boolean {
  try {
    const w = window as Window & {
      Capacitor?: { getPlatform?: () => string; isNativePlatform?: () => boolean };
    };
    if (w.Capacitor?.getPlatform?.() === "android") return true;
    if (androidNotify()?.notificationsState) return true;
    if (
      w.Capacitor?.isNativePlatform?.() &&
      /Android/i.test(navigator.userAgent)
    ) {
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

export function notificationsSupported(): boolean {
  if (typeof window === "undefined") return false;
  if (isCapacitorAndroid()) return true;
  return "Notification" in window;
}

export function notificationPermission(): NotificationPermission {
  if (!notificationsSupported()) return "denied";
  const native = androidNotify();
  if (native?.notificationsState) {
    try {
      const state = native.notificationsState();
      if (state === "granted" || state === "denied" || state === "default") {
        return state;
      }
    } catch {
      /* fall through */
    }
  }
  if (!("Notification" in window)) return "denied";
  return Notification.permission;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Ask once; resolves to true when granted. Safe to call repeatedly. */
export async function ensureNotifyPermission(): Promise<boolean> {
  if (!notificationsSupported()) return false;

  const native = androidNotify();
  if (native?.notificationsState && native.requestNotifications) {
    try {
      if (native.notificationsState() === "granted") return true;
      if (native.notificationsState() === "denied") {
        // Still open the prompt/settings — user may flip it on.
      }
      native.requestNotifications();
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        if (native.notificationsState() === "granted") return true;
      }
      return native.notificationsState() === "granted";
    } catch {
      return false;
    }
  }

  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  try {
    const res = await Notification.requestPermission();
    return res === "granted";
  } catch {
    return false;
  }
}

/**
 * Show a notification if allowed. No-op when unsupported or not granted.
 *
 * On iOS Home Screen PWAs, `new Notification()` often shows nothing while the
 * app is open (phone unlocked / in use). Lock-screen alerts still work because
 * they come from Web Push → service worker. Prefer `registration.showNotification`
 * so in-use alerts use the same path that already works when locked.
 */
export function notify(opts: NotifyOptions): void {
  try {
    const native = androidNotify();
    if (native?.showNotification && native.notificationsState) {
      if (native.notificationsState() !== "granted") return;
      native.showNotification(
        opts.title,
        opts.body || "",
        opts.tag || opts.url || "icc",
      );
      return;
    }

    if (!notificationsSupported() || Notification.permission !== "granted") return;
    void opts.force;

    const origin =
      typeof window !== "undefined" ? window.location.origin : "";
    const icon = `${origin}/icons/icon-192.png`;
    const badge = `${origin}/icons/icon-96.png`;
    const url = opts.url
      ? opts.url.startsWith("http")
        ? opts.url
        : `${origin}${opts.url.startsWith("/") ? "" : "/"}${opts.url}`
      : `${origin}/rooms`;

    void (async () => {
      try {
        if ("serviceWorker" in navigator) {
          const reg =
            (await navigator.serviceWorker.getRegistration("/")) ||
            (await navigator.serviceWorker.ready.catch(() => null));
          if (reg?.showNotification) {
            await reg.showNotification(opts.title, {
              body: opts.body,
              tag: opts.tag,
              icon,
              badge,
              data: { url },
            });
            return;
          }
        }
      } catch {
        /* fall through to Notification constructor */
      }

      try {
        const n = new Notification(opts.title, {
          body: opts.body,
          tag: opts.tag,
          icon,
          badge,
          data: { url },
        });
        n.onclick = () => {
          try {
            window.focus();
            window.location.href = url;
          } catch {
            /* ignore */
          }
          n.close();
        };
      } catch {
        /* notifications are best-effort */
      }
    })();
  } catch {
    /* notifications are best-effort */
  }
}

export async function dismissNotifications(tag: string): Promise<void> {
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    const reg = await navigator.serviceWorker.getRegistration("/");
    if (!reg) return;
    const open = await reg.getNotifications({ tag });
    open.forEach((n) => n.close());
  } catch {
    /* best-effort */
  }
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  // Capacitor Android WebView: skip SW — native notifications handle alerts.
  if (isCapacitorAndroid()) return null;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  try {
    return await navigator.serviceWorker.register("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
  } catch {
    return null;
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export async function subscribeToPush(): Promise<PushSubscription | null> {
  if (isCapacitorAndroid()) return null; // native local notifications instead
  const vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  if (!vapidPublicKey) return null;

  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (typeof window === "undefined" || !("PushManager" in window)) return null;
  if (!notificationsSupported() || Notification.permission !== "granted") return null;

  try {
    const registration = await registerServiceWorker();
    if (!registration) return null;
    await navigator.serviceWorker.ready;

    let existing = await registration.pushManager.getSubscription();
    if (!existing) {
      existing = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
    }
    return existing;
  } catch {
    return null;
  }
}
