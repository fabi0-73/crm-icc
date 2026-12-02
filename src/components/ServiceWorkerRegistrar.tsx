"use client";

import { useEffect } from "react";
import { registerServiceWorker } from "@/lib/notify";

/** Registers the PWA service worker on every page (login included). */
export function ServiceWorkerRegistrar() {
  useEffect(() => {
    void registerServiceWorker().then((reg) => {
      try {
        void reg?.update();
      } catch {
        /* ignore */
      }
    });
  }, []);
  return null;
}
