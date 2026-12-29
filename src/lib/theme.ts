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

/** Default when nothing is stored yet — compact dark desk. */
export const DEFAULT_THEME: Theme = "dark";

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
  // Keep the browser chrome (status bar / theme-color) in sync with the
  // chosen theme, not only with prefers-color-scheme.
  const color = dark ? "#16181d" : "#f6f5f2";
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    document.head.appendChild(meta);
  }
  meta.setAttribute("content", color);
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
)};}var d=t==="dark"||(t==="system"&&window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches);var e=document.documentElement;if(d){e.classList.add("dark");}else{e.classList.remove("dark");}var m=document.querySelector('meta[name="theme-color"]');if(!m){m=document.createElement("meta");m.setAttribute("name","theme-color");(document.head||e).appendChild(m);}m.setAttribute("content",d?"#16181d":"#f6f5f2");}catch(_){}})();`;

/** Turns on the bundled emoji font on Windows, Linux and Android. */
export const emojiInitScript = `(function(){try{var u=navigator.userAgent||"";if(/Windows|Linux|Android|CrOS/.test(u)&&window.CSS&&CSS.supports("font-tech(color-COLRv1)")){document.documentElement.setAttribute("data-emoji","icc")}}catch(_){}})();`;

/** Registers the PWA service worker as early as possible (helps PWABuilder / Lighthouse detect it). */
/**
 * Registers the SW early and recovers from poisoned chunk caches:
 * one automatic reload per build after SW activate / ChunkLoadError.
 * A controllerchange (and the activate message that accompanies it) does
 * not reload while sessionStorage icc:call-active is set.
 */
export const serviceWorkerInitScript = `(function(){try{if(!("serviceWorker" in navigator))return;var BUILD=${JSON.stringify(process.env.APP_BUILD_ID || "")};var KEY=BUILD?"icc:chunk-reload:"+BUILD:"icc:chunk-reload";var callActive=function(){try{return sessionStorage.getItem("icc:call-active")==="1"}catch(e){return false}};var reloadOnce=function(){try{if(sessionStorage.getItem(KEY)==="1")return;sessionStorage.setItem(KEY,"1")}catch(e){return}try{if("caches" in window){caches.keys().then(function(keys){return Promise.all(keys.map(function(k){return caches.delete(k)}))}).then(function(){location.reload()}).catch(function(){location.reload()});return}}catch(e){}location.reload()};var register=function(){var go=function(){return navigator.serviceWorker.register("/sw.js",{updateViaCache:"none"})};go().then(function(reg){try{reg.update()}catch(e){}}).catch(function(){setTimeout(function(){go().then(function(reg){try{reg.update()}catch(e){}}).catch(function(){})},800)})};if(navigator.serviceWorker.addEventListener){navigator.serviceWorker.addEventListener("message",function(ev){var d=ev&&ev.data;if(!d)return;if(d.type==="icc-force-reload"){reloadOnce();return}if(d.type==="icc-sw-activated"&&!callActive())reloadOnce()});navigator.serviceWorker.addEventListener("controllerchange",function(){if(!callActive())reloadOnce()})}window.addEventListener("error",function(ev){var m=(ev&&ev.message)||"";if(/Loading chunk|ChunkLoadError/i.test(m))reloadOnce()});window.addEventListener("unhandledrejection",function(ev){var r=ev&&ev.reason;var m=(r&&(r.message||String(r)))||"";if(/Loading chunk|ChunkLoadError/i.test(m))reloadOnce()});if(document.readyState==="complete"){register()}else{window.addEventListener("load",register)}}catch(e){}})();`;
