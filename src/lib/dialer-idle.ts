/** No mouse or keyboard input for this long → the sharer is away. */
export const DIALER_IDLE_MS = 5 * 60 * 1000;

export const DIALER_IDLE_LABEL = "5 minutes";

/** "Back at their computer" toast auto-dismiss. Away toasts stay until dismiss/back. */
export const DIALER_BACK_TOAST_MS = 8_000;

/**
 * Session-wide: which user_ids already showed an away toast. Survives
 * FullScreen ↔ floating remounts so the same idle does not re-alert.
 */
export const dialerAwayShown = new Set<string>();
