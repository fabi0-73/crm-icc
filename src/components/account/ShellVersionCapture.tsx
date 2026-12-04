"use client";

import { useEffect } from "react";

const DESKTOP_KEY = "icc.desktop.shellVersion";
const ANDROID_KEY = "icc.android.shellVersion";

/**
 * Persist shell version query params as soon as the app shell loads, before
 * client navigations strip ?iccAndroid= / ?iccDesktop= from the URL.
 */
export function ShellVersionCapture() {
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      const android = url.searchParams.get("iccAndroid");
      const desktop = url.searchParams.get("iccDesktop");
      if (android) {
        localStorage.setItem(ANDROID_KEY, android);
        try {
          sessionStorage.setItem("icc:android-shell", "1");
        } catch {
          /* ignore */
        }
      }
      if (desktop) localStorage.setItem(DESKTOP_KEY, desktop);

      const w = window as Window & {
        Capacitor?: { getPlatform?: () => string; isNativePlatform?: () => boolean };
        iccAndroid?: { getVersion?: () => string };
      };
      const isAndroid =
        w.Capacitor?.getPlatform?.() === "android" ||
        (typeof w.iccAndroid?.getVersion === "function") ||
        (/Android/i.test(navigator.userAgent) &&
          Boolean(w.Capacitor?.isNativePlatform?.()));
      if (isAndroid && w.iccAndroid?.getVersion) {
        try {
          const v = w.iccAndroid.getVersion();
          if (v) localStorage.setItem(ANDROID_KEY, v);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  return null;
}
