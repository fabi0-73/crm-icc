"use client";

import { useEffect } from "react";

/**
 * Keeps the `--vvh` CSS variable (used by the `h-app` utility) in sync
 * with the visual viewport. On iOS Safari the on-screen keyboard
 * OVERLAYS the layout viewport instead of resizing it, so `100dvh`
 * leaves the composer hidden behind the keyboard; sizing the shell to
 * `visualViewport.height` keeps it visible. Android (and Capacitor)
 * resize the layout viewport themselves, so the variable stays unset
 * there and `100dvh` wins.
 *
 * Safari also pans the visual viewport (a scroll, not only a resize)
 * to keep a focused field in view. Pinning `scrollTo(0, 0)` while that
 * field or a dialog is focused fights that pan and leaves the caret
 * under the keyboard.
 */
function visualHeight(): number {
  const vv = window.visualViewport;
  if (vv && vv.height > 0) return vv.height;
  return window.innerHeight;
}

/** True when resetting scroll would fight Safari's caret/dialog pan. */
function focusOwnsViewportScroll(): boolean {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return true;
  return el.closest("dialog, [role='dialog']") != null;
}

export function KeyboardInsets() {
  useEffect(() => {
    const vv = window.visualViewport;
    const root = document.documentElement;

    const update = () => {
      const height = visualHeight();
      // A pinch-zoom also shrinks the visual viewport; treating that as a
      // keyboard would collapse the whole shell to the zoomed area.
      if (vv && vv.scale > 1.01) {
        root.style.removeProperty("--vvh");
        return;
      }
      const gap = window.innerHeight - height;
      // Only a keyboard produces a large gap; toolbar collapse is small.
      if (gap > 80) {
        root.style.setProperty("--vvh", `${Math.round(height)}px`);
        if (
          !focusOwnsViewportScroll() &&
          (window.scrollX !== 0 || window.scrollY !== 0)
        ) {
          window.scrollTo(0, 0);
        }
      } else {
        root.style.removeProperty("--vvh");
      }
    };

    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    if (!vv) window.addEventListener("resize", update);
    update();
    return () => {
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
      if (!vv) window.removeEventListener("resize", update);
      root.style.removeProperty("--vvh");
    };
  }, []);

  return null;
}
