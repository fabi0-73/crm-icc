"use client";

import { useEffect, useRef, useState } from "react";

const DESKTOP_FEED = "https://chat.icenterconsult.com/desktop-updates/latest.yml";
const ANDROID_FEED = "https://chat.icenterconsult.com/android-updates/latest.json";
const DESKTOP_KEY = "icc.desktop.shellVersion";
const ANDROID_KEY = "icc.android.shellVersion";

type Platform = "windows" | "android" | "web";

type Info = {
  platform: Platform;
  installed: string | null;
  latest: string | null;
  updateUrl: string | null;
};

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

type IccAndroidBridge = {
  getVersion?: () => string;
  getVersionCode?: () => number;
  checkUpdate?: () => void;
  installFromUrl?: (url: string) => void;
};

type CapacitorAppPlugin = {
  getInfo?: () => Promise<{ version?: string; build?: string }>;
};

function desktopBridge(): IccDesktopBridge | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { iccDesktop?: IccDesktopBridge }).iccDesktop || null;
}

function androidBridge(): IccAndroidBridge | null {
  if (typeof window === "undefined") return null;
  return (window as Window & { iccAndroid?: IccAndroidBridge }).iccAndroid || null;
}

function capacitorApp(): CapacitorAppPlugin | null {
  try {
    const w = window as Window & {
      Capacitor?: { Plugins?: { App?: CapacitorAppPlugin } };
    };
    return w.Capacitor?.Plugins?.App || null;
  } catch {
    return null;
  }
}

function capacitorPlatform(): string | null {
  try {
    const w = window as Window & {
      Capacitor?: {
        getPlatform?: () => string;
        isNativePlatform?: () => boolean;
      };
    };
    if (w.Capacitor?.getPlatform) return w.Capacitor.getPlatform();
    if (
      w.Capacitor?.isNativePlatform?.() &&
      /Android/i.test(navigator.userAgent)
    ) {
      return "android";
    }
  } catch {
    /* ignore */
  }
  return null;
}

function isElectronShell(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Electron/i.test(navigator.userAgent);
}

function queryParam(name: string): string | null {
  try {
    return new URL(window.location.href).searchParams.get(name);
  } catch {
    return null;
  }
}

function readKey(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeKey(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

function parseLatestYml(yml: string): { version: string; file: string } | null {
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

function platformLabel(platform: Platform): string {
  if (platform === "windows") return "Windows app";
  if (platform === "android") return "Android app";
  return "Web browser";
}

function detectPlatform(): Platform {
  const cap = capacitorPlatform();
  const androidQ = queryParam("iccAndroid");
  const desktopQ = queryParam("iccDesktop");
  const hasAndroidNative = Boolean(
    androidBridge()?.getVersion ||
      androidBridge()?.checkUpdate ||
      androidBridge()?.installFromUrl,
  );

  if (cap === "android" || hasAndroidNative || androidQ || readKey(ANDROID_KEY)) {
    return "android";
  }
  if (
    isElectronShell() ||
    desktopBridge()?.getVersion ||
    desktopQ ||
    readKey(DESKTOP_KEY)
  ) {
    return "windows";
  }
  if (/Android/i.test(navigator.userAgent) && capacitorPlatform() !== null) {
    return "android";
  }
  return "web";
}

/** Leave the Capacitor WebView so Android can download/install the APK. */
function openApkOutsideWebView(apkUrl: string) {
  try {
    const u = new URL(apkUrl);
    const intent =
      `intent://${u.host}${u.pathname}${u.search}#Intent;` +
      `scheme=${u.protocol.replace(":", "")};` +
      `action=android.intent.action.VIEW;` +
      `type=application/vnd.android.package-archive;` +
      `S.browser_fallback_url=${encodeURIComponent(apkUrl)};` +
      `end`;
    window.location.href = intent;
    return;
  } catch {
    /* fall through */
  }
  const a = document.createElement("a");
  a.href = apkUrl;
  a.target = "_blank";
  a.rel = "noopener";
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * Shows which shell update is currently installed, with a button that
 * downloads and opens the Android/Windows installer.
 */
export function InstalledAppVersion() {
  const [info, setInfo] = useState<Info | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stopProgressRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      const androidQ = queryParam("iccAndroid");
      const desktopQ = queryParam("iccDesktop");
      if (androidQ) writeKey(ANDROID_KEY, androidQ);
      if (desktopQ) writeKey(DESKTOP_KEY, desktopQ);

      const platform = detectPlatform();
      let installed: string | null = null;

      if (platform === "android") {
        installed = androidQ || readKey(ANDROID_KEY);
        const bridge = androidBridge();
        if (bridge?.getVersion) {
          try {
            const v = bridge.getVersion();
            if (v) {
              installed = v;
              writeKey(ANDROID_KEY, v);
            }
          } catch {
            /* ignore */
          }
        }
        if (!installed) {
          try {
            const appInfo = await capacitorApp()?.getInfo?.();
            if (appInfo?.version) {
              installed = appInfo.version;
              writeKey(ANDROID_KEY, appInfo.version);
            }
          } catch {
            /* ignore */
          }
        }
      } else if (platform === "windows") {
        installed = desktopQ || readKey(DESKTOP_KEY);
        const bridge = desktopBridge();
        if (bridge?.getVersion) {
          try {
            const v = await bridge.getVersion();
            if (v) {
              installed = v;
              writeKey(DESKTOP_KEY, v);
            }
          } catch {
            /* ignore */
          }
        }
      }

      let latest: string | null = null;
      let updateUrl: string | null = null;
      try {
        if (platform === "windows") {
          const res = await fetch(DESKTOP_FEED, { cache: "no-store" });
          if (res.ok) {
            const parsed = parseLatestYml(await res.text());
            if (parsed) {
              latest = parsed.version;
              updateUrl = `https://chat.icenterconsult.com/desktop-updates/${parsed.file}`;
            }
          }
        } else if (platform === "android") {
          const res = await fetch(ANDROID_FEED, { cache: "no-store" });
          if (res.ok) {
            const json = (await res.json()) as {
              versionName?: string;
              url?: string;
            };
            latest = json.versionName || null;
            updateUrl = json.url || null;
          }
        } else {
          const winRes = await fetch(DESKTOP_FEED, { cache: "no-store" });
          if (winRes.ok) {
            const parsed = parseLatestYml(await winRes.text());
            if (parsed) {
              latest = parsed.version;
              updateUrl = `https://chat.icenterconsult.com/desktop-updates/${parsed.file}`;
            }
          }
        }
      } catch {
        /* ignore */
      }

      if (!cancelled) setInfo({ platform, installed, latest, updateUrl });
    })();

    return () => {
      cancelled = true;
      stopProgressRef.current?.();
      stopProgressRef.current = null;
    };
  }, []);

  async function updateNow() {
    if (!info || busy) return;
    setError(null);
    setBusy(true);
    setProgress("Starting update…");

    try {
      if (info.platform === "android") {
        if (!info.updateUrl) {
          setError("Could not reach the Android update feed.");
          setBusy(false);
          return;
        }

        const bridge = androidBridge();
        // Prefer native DownloadManager → system installer.
        if (bridge?.installFromUrl) {
          bridge.installFromUrl(info.updateUrl);
          setProgress(
            "Downloading… when it finishes, tap Install on the Android prompt.",
          );
          setBusy(false);
          return;
        }
        if (bridge?.checkUpdate) {
          bridge.checkUpdate();
          setProgress(
            "Downloading… when it finishes, tap Install on the Android prompt.",
          );
          setBusy(false);
          return;
        }

        // Older Android shells: leave the WebView via intent so the system
        // browser / package installer can handle the APK.
        openApkOutsideWebView(info.updateUrl);
        setProgress(
          "Opening the download… install the APK when Android asks, then reopen ICC Desk.",
        );
        setBusy(false);
        return;
      }

      if (info.platform === "windows") {
        if (!info.updateUrl) {
          setError("Could not reach the Windows update feed.");
          setBusy(false);
          return;
        }
        const bridge = desktopBridge();
        if (bridge?.installUpdate) {
          stopProgressRef.current?.();
          stopProgressRef.current =
            bridge.onInstallProgress?.((payload) => {
              if (payload.phase === "downloading") {
                const pct =
                  typeof payload.percent === "number"
                    ? ` ${payload.percent}%`
                    : "";
                setProgress(`Downloading update${pct}…`);
              } else if (payload.phase === "installing") {
                setProgress("Installing and restarting…");
              } else if (payload.phase === "error") {
                setProgress(null);
                setError(payload.message || "Update failed");
              }
            }) || null;

          const result = await bridge.installUpdate(info.updateUrl);
          if (result?.ok === false) {
            setError(result.message || "Update failed");
            setProgress(null);
            setBusy(false);
            return;
          }
          if (result?.mode === "up-to-date") {
            setProgress(null);
            setBusy(false);
            setInfo((cur) =>
              cur ? { ...cur, installed: cur.latest || cur.installed } : cur,
            );
            return;
          }
          setProgress("Restarting ICC Desk…");
          return;
        }
        window.open(info.updateUrl, "_blank", "noopener,noreferrer");
        setProgress("Opened installer — finish setup, then reopen ICC Desk.");
        setBusy(false);
        return;
      }

      if (info.updateUrl) {
        window.open(info.updateUrl, "_blank", "noopener,noreferrer");
        setProgress("Download started.");
        setBusy(false);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
      setProgress(null);
      setBusy(false);
    }
  }

  if (!info) {
    return (
      <div className="rounded-2xl border border-line bg-paper p-4 shadow-xs">
        <h2 className="mb-1 text-[15px] font-semibold text-ink">App update</h2>
        <p className="text-[13px] text-muted">Checking installed version…</p>
      </div>
    );
  }

  const label = platformLabel(info.platform);
  const installed = info.installed;
  const behind =
    !!info.latest && (!installed || cmpSemver(installed, info.latest) < 0);
  let status: string | null = null;
  if (info.platform !== "web" && installed && info.latest) {
    status = behind ? `Update available: ${info.latest}` : "Up to date";
  } else if (info.platform !== "web" && info.latest && !installed) {
    status = `Latest published: ${info.latest}`;
  } else if (info.platform === "web" && info.latest) {
    status = `Latest Windows installer: ${info.latest}`;
  }

  const canUpdate =
    info.platform === "android" ||
    info.platform === "windows" ||
    (info.platform === "web" && !!info.updateUrl);

  return (
    <div className="rounded-2xl border border-line bg-paper p-4 shadow-xs">
      <h2 className="mb-1 text-[15px] font-semibold text-ink">App update</h2>
      <p className="text-[13px] text-muted">
        Which ICC Desk install this device is running.
      </p>
      <div className="mt-3 flex items-baseline justify-between gap-3">
        <span className="text-[14px] font-medium text-ink">{label}</span>
        <span className="font-mono text-[14px] tabular-nums text-ink">
          {installed
            ? `v${installed}`
            : info.platform === "web"
              ? "—"
              : "Unknown"}
        </span>
      </div>
      {status && (
        <p
          className={`mt-2 text-[12px] ${
            status === "Up to date"
              ? "text-emerald-700 dark:text-emerald-400"
              : "text-amber-700 dark:text-amber-400"
          }`}
        >
          {status}
        </p>
      )}
      {info.platform === "web" && (
        <p className="mt-2 text-[12px] text-muted">
          Opened in a browser — use the button for the Windows installer. In the
          Windows or Android app, this updates that install directly.
        </p>
      )}
      {canUpdate && (
        <button
          type="button"
          onClick={() => void updateNow()}
          disabled={busy || (info.platform === "windows" && !behind)}
          className="mt-3 w-full rounded-xl bg-brand-600 px-3 py-2.5 text-[14px] font-semibold text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy
            ? "Updating…"
            : behind || info.platform === "web" || info.platform === "android"
              ? info.latest
                ? `Update to v${info.latest}`
                : "Update to latest"
              : "You're on the latest"}
        </button>
      )}
      {progress && (
        <p className="mt-2 text-[12px] text-muted" role="status">
          {progress}
        </p>
      )}
      {error && (
        <p
          className="mt-2 text-[12px] text-red-600 dark:text-red-400"
          role="alert"
        >
          {error}
        </p>
      )}
    </div>
  );
}
