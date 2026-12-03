"use client";

/**
 * Silent for the person sharing. While *this* tab is screensharing,
 * reports away after DIALER_IDLE_MS with no activity.
 *
 * Prefer OS IdleDetector when available (covers working in the shared app).
 * Without it, CRM-window silence only counts while the CRM tab is visible —
 * a background CRM tab must not mark someone away while they use the share.
 */

import { useEffect, useMemo, useRef } from "react";
import { useCall } from "@/components/call/CallProvider";
import { createClient } from "@/lib/supabase/client";
import { DIALER_IDLE_MS } from "@/lib/dialer-idle";

const INPUT_KEY = "icc-dialer-last-input";
const CHECK_MS = 10_000;
const CLEAR_ATTEMPTS = 4;

type IdleDetectorLike = {
  userState: "active" | "idle";
  addEventListener: (type: "change", listener: () => void) => void;
  removeEventListener: (type: "change", listener: () => void) => void;
  start: (options: { threshold: number }) => Promise<void>;
};

function IdleDetectorCtor():
  | (new () => IdleDetectorLike)
  | null {
  if (typeof window === "undefined") return null;
  const w = window as Window & {
    IdleDetector?: new () => IdleDetectorLike;
  };
  return w.IdleDetector ?? null;
}

export function DialerIdleReporter() {
  const { sharing, phase, userRole } = useCall();
  const monitoring = phase === "in-call" && sharing && userRole === "assistant";
  const supabase = useMemo(() => createClient(), []);
  const hasOsIdleRef = useRef(false);

  useEffect(() => {
    if (!monitoring) return;
    let cancelled = false;
    const away = { current: false };
    const last = { current: Date.now() };
    let idleDetector: IdleDetectorLike | null = null;
    let onIdleChange: (() => void) | null = null;
    hasOsIdleRef.current = false;

    const report = async (next: boolean) => {
      if (cancelled || away.current === next) return;
      const { error } = await supabase.rpc("report_dialer_activity", {
        p_away: next,
      });
      if (cancelled) return;
      if (error) {
        console.warn("dialer activity", error.message);
        return;
      }
      away.current = next;
    };

    const clearAwayWithRetry = async () => {
      if (!away.current) return;
      for (let i = 0; i < CLEAR_ATTEMPTS; i++) {
        const { error } = await supabase.rpc("report_dialer_activity", {
          p_away: false,
        });
        if (!error) {
          away.current = false;
          return;
        }
        console.warn("dialer activity clear", error.message);
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    };

    try {
      localStorage.setItem(INPUT_KEY, String(Date.now()));
    } catch {
      /* private mode */
    }

    let lastWrite = 0;
    const onInput = () => {
      const now = Date.now();
      last.current = now;
      if (now - lastWrite > 2000) {
        lastWrite = now;
        try {
          localStorage.setItem(INPUT_KEY, String(now));
        } catch {
          /* private mode */
        }
      }
      if (away.current) void report(false);
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key !== INPUT_KEY || !e.newValue) return;
      const t = Number(e.newValue);
      if (Number.isFinite(t) && t > last.current) last.current = t;
      if (away.current) void report(false);
    };

    const checkIdleFromCrm = () => {
      // OS IdleDetector owns away=true when present.
      if (hasOsIdleRef.current) return;
      // CRM silence while the tab is hidden ≈ working in the shared app.
      if (document.visibilityState !== "visible") return;
      let stored = 0;
      try {
        stored = Number(localStorage.getItem(INPUT_KEY) || 0);
      } catch {
        stored = 0;
      }
      const seen = Math.max(last.current, Number.isFinite(stored) ? stored : 0);
      if (Date.now() - seen >= DIALER_IDLE_MS) void report(true);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") checkIdleFromCrm();
    };

    const opts: AddEventListenerOptions = { capture: true, passive: true };
    const events = [
      "pointerdown",
      "keydown",
      "wheel",
      "touchstart",
      "mousemove",
    ] as const;
    for (const name of events) window.addEventListener(name, onInput, opts);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onInput);

    const timer = window.setInterval(checkIdleFromCrm, CHECK_MS);

    void (async () => {
      const Ctor = IdleDetectorCtor();
      if (!Ctor) return;
      try {
        const perm = await (
          navigator.permissions as Permissions & {
            query: (desc: { name: string }) => Promise<PermissionStatus>;
          }
        ).query({ name: "idle-detection" });
        if (perm.state === "denied") return;
        const detector = new Ctor();
        onIdleChange = () => {
          if (cancelled) return;
          if (detector.userState === "active") onInput();
          else if (detector.userState === "idle") void report(true);
        };
        detector.addEventListener("change", onIdleChange);
        await detector.start({ threshold: Math.max(60_000, DIALER_IDLE_MS) });
        if (cancelled) {
          detector.removeEventListener("change", onIdleChange);
          return;
        }
        idleDetector = detector;
        hasOsIdleRef.current = true;
      } catch {
        /* unsupported / permission dismissed — visible-CRM fallback only */
      }
    })();

    return () => {
      cancelled = true;
      clearInterval(timer);
      for (const name of events) window.removeEventListener(name, onInput, opts);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onInput);
      if (idleDetector && onIdleChange) {
        try {
          idleDetector.removeEventListener("change", onIdleChange);
        } catch {
          /* ignore */
        }
      }
      void clearAwayWithRetry();
    };
  }, [monitoring, supabase]);

  return null;
}
