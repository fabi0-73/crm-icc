"use client";

import { useEffect } from "react";
import { notificationPermission } from "@/lib/notify";
import { savePushSubscription } from "@/lib/push/client";

/**
 * Invisible helper mounted app-wide. If this device has already granted
 * notification permission, it (re)registers the browser's push subscription
 * with the server on load and whenever the app becomes visible again.
 *
 * That resync is required on iPhone: WebKit revokes subscriptions after
 * silent pushes, and iOS often does not fire `pushsubscriptionchange`, so
 * the only reliable recovery is to subscribe again on each open.
 */
export function PushRegistrar() {
  useEffect(() => {
    let cancelled = false;

    async function sync() {
      if (cancelled) return;
      if (notificationPermission() !== "granted") return;
      await savePushSubscription();
    }

    void sync();

    const onVisible = () => {
      if (document.visibilityState === "visible") void sync();
    };
    const onFocus = () => void sync();
    const onMessage = (event: MessageEvent) => {
      if (event?.data?.type === "icc-pushsubscriptionchange") void sync();
    };

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onFocus);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.addEventListener("message", onMessage);
    }

    // Periodic soft resync while the app stays open (covers rotated endpoints).
    const interval = window.setInterval(() => void sync(), 5 * 60 * 1000);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onFocus);
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.removeEventListener("message", onMessage);
      }
      window.clearInterval(interval);
    };
  }, []);

  return null;
}
