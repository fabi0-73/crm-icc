"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { registerServiceWorker } from "@/lib/notify";

/** Registers the PWA service worker on every page (login included). */
export function ServiceWorkerRegistrar() {
  const router = useRouter();

  useEffect(() => {
    void registerServiceWorker().then((reg) => {
      try {
        void reg?.update();
      } catch {
        /* ignore */
      }
    });
  }, []);

  // Notification tap → open the right chat when a window is already open
  // (client.navigate is missing on iOS / some browsers).
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      const data = event?.data;
      if (!data || data.type !== "icc-navigate" || typeof data.url !== "string") {
        return;
      }
      try {
        const path = new URL(data.url, window.location.origin);
        if (path.origin !== window.location.origin) return;
        router.push(path.pathname + path.search + path.hash);
      } catch {
        /* ignore */
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [router]);

  return null;
}
