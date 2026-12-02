/**
 * Theme primitives shared by the no-flash boot script (see layout.tsx),
 * the ThemeProvider, and the ThemeToggle.
 *
 * Strategy: Tailwind v4 "class" dark mode. `.dark` on <html> flips the
 * semantic color tokens (defined in globals.css), which flips the whole app
 * because components consume those tokens. The user's choice is one of three
 * modes persisted under `icc.theme`; "system" tracks the OS preference live.
 */

export type Theme = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

/** localStorage key holding the persisted preference. */
export const THEME_STORAGE_KEY = "icc.theme";

/** Default when nothing is stored yet. */
export const DEFAULT_THEME: Theme = "system";

export function isTheme(value: unknown): value is Theme {
  return value === "light" || value === "dark" || value === "system";
}

/** Read the persisted preference (client only). Falls back to the default. */
export function readStoredTheme(): Theme {
  if (typeof window === "undefined") return DEFAULT_THEME;
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isTheme(stored) ? stored : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

/** True when the OS currently prefers a dark color scheme. */
export function systemPrefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Collapse a mode into the concrete light/dark that should be applied now. */
export function resolveTheme(theme: Theme): ResolvedTheme {
  if (theme === "system") return systemPrefersDark() ? "dark" : "light";
  return theme;
}

/** Add/remove the `.dark` class on <html> to match the given mode. */
export function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  const dark = resolveTheme(theme) === "dark";
  document.documentElement.classList.toggle("dark", dark);
}

/**
 * Inline <script> body injected into <head> so the `.dark` class is set from
 * the stored/system preference BEFORE first paint — no light flash on load.
 * Kept dependency-free and defensive; mirrors the logic above exactly.
 */
export const themeInitScript = `(function(){try{var k=${JSON.stringify(
  THEME_STORAGE_KEY,
)};var t=window.localStorage.getItem(k);if(t!=="light"&&t!=="dark"&&t!=="system"){t=${JSON.stringify(
  DEFAULT_THEME,
)};}var d=t==="dark"||(t==="system"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var e=document.documentElement;if(d){e.classList.add("dark");}else{e.classList.remove("dark");}}catch(_){}})();`;

/** Registers the PWA service worker as early as possible (helps PWABuilder / Lighthouse detect it). */
/**
 * Registers the SW early and recovers from poisoned chunk caches:
 * one automatic reload after SW activate / ChunkLoadError.
 */
export const serviceWorkerInitScript = `(function(){try{if(!("serviceWorker" in navigator))return;var KEY="icc:chunk-reload";var reloadOnce=function(){try{if(sessionStorage.getItem(KEY)==="1")return;sessionStorage.setItem(KEY,"1")}catch(e){return}try{if("caches" in window){caches.keys().then(function(keys){return Promise.all(keys.map(function(k){return caches.delete(k)}))}).then(function(){location.reload()}).catch(function(){location.reload()});return}}catch(e){}location.reload()};var register=function(){navigator.serviceWorker.register("/sw.js",{scope:"/",updateViaCache:"none"}).then(function(reg){try{reg.update()}catch(e){}}).catch(function(){})};if(navigator.serviceWorker.addEventListener){navigator.serviceWorker.addEventListener("message",function(ev){var d=ev&&ev.data;if(!d)return;if(d.type==="icc-sw-activated"||d.type==="icc-force-reload")reloadOnce()});navigator.serviceWorker.addEventListener("controllerchange",function(){reloadOnce()})}window.addEventListener("error",function(ev){var m=(ev&&ev.message)||"";if(/Loading chunk|ChunkLoadError/i.test(m))reloadOnce()});window.addEventListener("unhandledrejection",function(ev){var r=ev&&ev.reason;var m=(r&&(r.message||String(r)))||"";if(/Loading chunk|ChunkLoadError/i.test(m))reloadOnce()});if(document.readyState==="complete"){register()}else{window.addEventListener("load",register)}}catch(e){}})();`;
