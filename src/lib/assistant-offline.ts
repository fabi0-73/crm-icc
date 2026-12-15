/**
 * Multi-tab safe "last tab closed → Off Work" helpers.
 * PresenceProvider heartbeats tabs; only the last leaving tab beacons.
 */

const TABS_KEY = "icc-status-tabs";
const JUST_SET_KEY = "icc-status-just-set";
/** Ignore offline beacons right after a manual status click (reload race). */
export const STATUS_SET_GRACE_MS = 4_000;
/** Other tabs are considered alive if they beat within this window. */
export const TAB_ALIVE_MS = 20_000;

type TabsMap = Record<string, number>;

function readTabs(): TabsMap {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as TabsMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeTabs(map: TabsMap) {
  try {
    localStorage.setItem(TABS_KEY, JSON.stringify(map));
  } catch {
    /* private mode */
  }
}

export function markStatusJustSet() {
  try {
    sessionStorage.setItem(JUST_SET_KEY, String(Date.now()));
  } catch {
    /* private mode */
  }
}

function withinSetGrace(): boolean {
  try {
    const t = Number(sessionStorage.getItem(JUST_SET_KEY) || 0);
    return Number.isFinite(t) && Date.now() - t < STATUS_SET_GRACE_MS;
  } catch {
    return false;
  }
}

/** Keep this tab visible to other tabs. */
export function beatStatusTab(tabId: string) {
  const map = readTabs();
  const now = Date.now();
  for (const [id, t] of Object.entries(map)) {
    if (now - t > TAB_ALIVE_MS * 2) delete map[id];
  }
  map[tabId] = now;
  writeTabs(map);
}

/**
 * Remove this tab. Returns true when no other fresh tab remains — caller
 * should then beacon Off Work.
 */
export function leaveStatusTab(tabId: string): boolean {
  const map = readTabs();
  delete map[tabId];
  const now = Date.now();
  let others = false;
  for (const [id, t] of Object.entries(map)) {
    if (now - t > TAB_ALIVE_MS * 2) {
      delete map[id];
      continue;
    }
    if (id !== tabId) others = true;
  }
  writeTabs(map);
  return !others;
}

/** Fire-and-forget clock-out when this was the last CRM tab. */
export function maybeBeaconClockClose(tabId: string) {
  if (!leaveStatusTab(tabId)) return;
  try {
    const body = new Blob(["{}"], { type: "application/json" });
    if (!navigator.sendBeacon?.("/api/clock-offline", body)) {
      void fetch("/api/clock-offline", {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }).catch(() => undefined);
    }
  } catch {
    /* ignore */
  }
}

/** Fire-and-forget Off Work when this was the last CRM tab. */
export function maybeBeaconOffWork(tabId: string) {
  if (withinSetGrace()) return;
  if (!leaveStatusTab(tabId)) return;
  try {
    const body = new Blob(["{}"], { type: "application/json" });
    if (!navigator.sendBeacon?.("/api/assistant-offline", body)) {
      void fetch("/api/assistant-offline", {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }).catch(() => undefined);
    }
  } catch {
    /* ignore */
  }
}
