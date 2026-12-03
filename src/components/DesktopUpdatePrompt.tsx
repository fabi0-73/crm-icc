"use client";

import { useEffect, useRef, useState } from "react";

const FEED = "https://chat.icenterconsult.com/desktop-updates/latest.yml";
const VERSION_KEY = "icc.desktop.shellVersion";
const AUTO_KEY = "icc.desktop.autoUpdateFor";

type IccDesktopBridge = {
  getVersion?: () => Promise<string>;
  installUpdate?: (
    url?: string | null,
  ) => Promise<{ ok?: boolean; mode?: string; message?: string }>;
  onInstallProgress?: (
    handler: (payload: {
      phase?: string;
      percent?: number | null;
      message?: string;
    }) => void,
  ) => () => void;
};

function desktopBridge(): IccDesktopBridge | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { iccDesktop?: IccDesktopBridge }).iccDesktop || null;
}

function isElectronShell(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Electron/i.test(navigator.userAgent);
}

function readQueryVersion(): string | null {
  try {
    return new URL(window.location.href).searchParams.get("iccDesktop");
  } catch {
    return null;
  }
}

function storeVersion(version: string) {
  try {
    localStorage.setItem(VERSION_KEY, version);
  } catch {
    /* ignore */
  }
}

function readStoredVersion(): string | null {
  try {
    return localStorage.getItem(VERSION_KEY);
  } catch {
    return null;
  }
}

function parseLatestVersion(yml: string): { version: string; file: string } | null {
  const version = /^\s*version:\s*([^\s]+)/m.exec(yml)?.[1];
  const file =
    /^\s*path:\s*([^\s]+)/m.exec(yml)?.[1] ||
    /^\s*-\s*url:\s*([^\s]+)/m.exec(yml)?.[1];
  if (!version || !file) return null;
  return { version, file };
}

function cmpSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/**
 * Silent background desktop updates only — no download buttons, no Setup.exe
 * prompts. Shells with the iccDesktop bridge apply updates themselves; older
 * shells rely on electron-updater once they have been upgraded once.
 */
export function DesktopUpdatePrompt() {
  const [status, setStatus] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (!isElectronShell()) return;
    if (started.current) return;
    started.current = true;

    let stopProgress: (() => void) | undefined;
    let cancelled = false;

    (async () => {
      const bridge = desktopBridge();
      const fromQuery = readQueryVersion();
      if (fromQuery) storeVersion(fromQuery);

      let installed = fromQuery || readStoredVersion();
      if (bridge?.getVersion) {
        try {
          const v = await bridge.getVersion();
          if (v) {
            installed = v;
            storeVersion(v);
          }
        } catch {
          /* ignore */
        }
      }

      // Modern shells already auto-update from main process. Only kick an
      // install here when we can confirm the shell is behind AND the bridge
      // can silent-install — never trigger a browser Setup download.
      // An unknown installed version must not start an install.
      if (!bridge?.installUpdate || !installed?.trim()) return;

      try {
        const res = await fetch(FEED, { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const parsed = parseLatestVersion(await res.text());
        if (!parsed || cancelled) return;

        if (installed && cmpSemver(installed, parsed.version) >= 0) return;

        try {
          if (sessionStorage.getItem(AUTO_KEY) === parsed.version) return;
          sessionStorage.setItem(AUTO_KEY, parsed.version);
        } catch {
          /* ignore */
        }

        const href = `https://chat.icenterconsult.com/desktop-updates/${parsed.file}`;
        setStatus("Updating ICC Desk in the background…");
        stopProgress = bridge.onInstallProgress?.((payload) => {
          if (payload.phase === "downloading") {
            const pct =
              typeof payload.percent === "number" ? ` ${payload.percent}%` : "";
            setStatus(`Updating ICC Desk${pct}…`);
          } else if (payload.phase === "installing") {
            setStatus("Restarting ICC Desk…");
          } else if (payload.phase === "error") {
            setStatus(null);
          }
        });

        const result = await bridge.installUpdate(href);
        if (cancelled) return;
        if (result?.mode === "up-to-date" || result?.ok === false) {
          setStatus(null);
          return;
        }
        setStatus("Restarting ICC Desk…");
      } catch {
        setStatus(null);
      }
    })();

    return () => {
      cancelled = true;
      stopProgress?.();
    };
  }, []);

  if (!status) return null;

  return (
    <div
      role="status"
      className="fixed left-1/2 top-[max(0.5rem,env(safe-area-inset-top))] z-[145] flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-3 rounded-full border border-line/70 bg-paper py-1.5 px-4 shadow-lg"
    >
      <span className="truncate text-[13px] text-ink">{status}</span>
    </div>
  );
}
