"use client";

/**
 * Desktop / mobile pop-up notifications via the Web Notifications API,
 * with a native Android path for the Capacitor ICC Desk app (WebView has
 * no Notification API, which previously showed as "Unavailable").
 *
 * Android shell fixes here are server-pushed (no APK reinstall): the WebView
 * loads this site live. Older APKs with a buggy native permission state still
 * get alerts because we always call showNotification and re-request permission.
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

type IccDesktopNotify = {
  getVersion?: () => Promise<string> | string;
  notify?: (payload: {
    title: string;
    body?: string;
    tag?: string;
    url?: string;
  }) => void;
  dismissNotification?: (tag: string) => void;
};

function androidNotify(): IccAndroidNotify | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { iccAndroid?: IccAndroidNotify }).iccAndroid || null;
}

function desktopNotify(): IccDesktopNotify | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { iccDesktop?: IccDesktopNotify }).iccDesktop || null;
}

/**
 * True inside the ICC Desk Electron shell. The preload bridge is the
 * reliable signal; the query param and saved version cover the first paint
 * before the bridge is read.
 */
export function isDesktopShell(): boolean {
  try {
    const bridge = desktopNotify();
    if (bridge?.notify || bridge?.getVersion) return true;
    if (typeof window === "undefined") return false;
    if (new URLSearchParams(window.location.search).has("iccDesktop")) return true;
    if (window.localStorage.getItem("icc.desktop.shellVersion")) return true;
  } catch {
    /* ignore */
  }
  return false;
}

/** True inside the ICC Desk Capacitor Android shell (native local notifications). */
export function isCapacitorAndroid(): boolean {
  try {
    const w = window as Window & {
      Capacitor?: { getPlatform?: () => string; isNativePlatform?: () => boolean };
    };
    if (w.Capacitor?.getPlatform?.() === "android") return true;
    if (androidNotify()?.showNotification || androidNotify()?.notificationsState) {
      return true;
    }
    if (
      w.Capacitor?.isNativePlatform?.() &&
      /Android/i.test(navigator.userAgent)
    ) {
      return true;
    }
    // Capacitor loads with ?iccAndroid=… even before the JS bridge attaches.
    if (typeof window !== "undefined" && /Android/i.test(navigator.userAgent)) {
      if (new URLSearchParams(window.location.search).has("iccAndroid")) return true;
      try {
        if (window.sessionStorage.getItem("icc:android-shell")) return true;
        if (window.localStorage.getItem("icc.android.shellVersion")) return true;
      } catch {
        /* ignore */
      }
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

/**
 * Older Android APKs mis-report permission as "denied" before the OS prompt.
 * For UX (prompt / settings), treat that as "default" until the bridge is up
 * and we've seen a real grant — still show Enable.
 */
export function notificationPermission(): NotificationPermission {
  if (!notificationsSupported()) return "denied";
  if (isCapacitorAndroid()) {
    const native = androidNotify();
    if (!native?.notificationsState) return "default";
    try {
      const state = native.notificationsState();
      if (state === "granted") return "granted";
      // "denied" from buggy native builds is unreliable — keep offering Enable.
      return "default";
    } catch {
      return "default";
    }
  }
  if (!("Notification" in window)) return "denied";
  return Notification.permission;
}

function sleep(ms: number) {
  return Promise.resolve().then(
    () => new Promise<void>((r) => setTimeout(r, ms)),
  );
}

async function waitForAndroidBridge(
  tries = 40,
): Promise<IccAndroidNotify | null> {
  for (let i = 0; i < tries; i++) {
    const native = androidNotify();
    if (native?.showNotification || native?.requestNotifications) return native;
    await sleep(250);
  }
  return androidNotify();
}

/** Ask once; resolves to true when granted. Safe to call repeatedly. */
export async function ensureNotifyPermission(): Promise<boolean> {
  if (!notificationsSupported()) return false;

  if (isCapacitorAndroid()) {
    const native = await waitForAndroidBridge();
    if (!native?.requestNotifications) return false;
    try {
      // Always re-trigger the OS / settings path. Older APKs lie about "denied".
      native.requestNotifications();
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        try {
          if (native.notificationsState?.() === "granted") return true;
        } catch {
          /* keep waiting */
        }
      }
      // Even if state never flips, showNotification may still work after allow.
      return true;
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

async function notifyAndroid(opts: NotifyOptions): Promise<void> {
  const native = await waitForAndroidBridge();
  if (!native?.showNotification) return;
  try {
    // Soft-request permission in case the user never got the OS dialog.
    try {
      if (native.requestNotifications && native.notificationsState?.() !== "granted") {
        native.requestNotifications();
      }
    } catch {
      /* ignore */
    }
    // Always post — ignore buggy "denied". Native no-ops if OS truly blocks.
    native.showNotification(
      opts.title,
      opts.body || "",
      opts.tag || opts.url || "icc",
    );
  } catch {
    /* best-effort */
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
    if (isCapacitorAndroid()) {
      void notifyAndroid(opts);
      return;
    }

    // The Windows shell keeps running when the window is hidden. Web Push
    // never registers there, so the toast has to come from the Electron
    // process or a minimized/closed window stays silent.
    if (isDesktopShell()) {
      const bridge = desktopNotify();
      if (bridge?.notify) {
        try {
          const origin =
            typeof window !== "undefined" ? window.location.origin : "";
          const url = opts.url
            ? opts.url.startsWith("http")
              ? opts.url
              : `${origin}${opts.url.startsWith("/") ? "" : "/"}${opts.url}`
            : `${origin}/rooms`;
          bridge.notify({
            title: opts.title,
            body: opts.body || "",
            tag: opts.tag || "icc",
            url,
          });
          return;
        } catch {
          /* fall through to the Web Notification path */
        }
      }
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
    desktopNotify()?.dismissNotification?.(tag);
  } catch {
    /* best-effort */
  }
  try {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    const reg = await navigator.serviceWorker.getRegistration("/");
    if (!reg) return;
    // Exact tag, plus call-{id} / missed-{id} when callers pass "call".
    const open = await reg.getNotifications();
    open
      .filter(
        (n) =>
          n.tag === tag ||
          (tag.length > 0 && typeof n.tag === "string" && n.tag.startsWith(`${tag}-`)),
      )
      .forEach((n) => n.close());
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
    // iPhone Safari sometimes fails the first script fetch. One retry
    // is enough when the failure was transient.
    try {
      await new Promise((resolve) => setTimeout(resolve, 800));
      return await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      });
    } catch {
      return null;
    }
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
