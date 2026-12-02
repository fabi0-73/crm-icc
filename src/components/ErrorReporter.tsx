"use client";

import { useEffect } from "react";
import { reportClientError } from "@/lib/client-errors";

/** Uncaught errors outside React's render (timers, events, promises) go to
 *  the server log too — a call or realtime callback can fail there. */
const CHUNK_RELOAD_KEY = "icc:chunk-reload";

function reloadOnceForBadChunk() {
  try {
    if (sessionStorage.getItem(CHUNK_RELOAD_KEY) === "1") return;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, "1");
  } catch {
    return;
  }
  const go = () => {
    window.location.reload();
  };
  if ("caches" in window) {
    void caches
      .keys()
      .then((keys) => Promise.all(keys.map((k) => caches.delete(k))))
      .then(go, go);
    return;
  }
  go();
}

function isChunkLoadFailure(value: unknown): boolean {
  const msg =
    typeof value === "string"
      ? value
      : value instanceof Error
        ? value.message
        : value && typeof value === "object" && "message" in value
          ? String((value as { message: unknown }).message)
          : String(value ?? "");
  return /Loading chunk|ChunkLoadError/i.test(msg);
}

export function ErrorReporter() {
  useEffect(() => {
    const onError = (e: ErrorEvent) => {
      // Harmless browser chatter, not a crash.
      if (/ResizeObserver loop/.test(e.message)) return;
      if (isChunkLoadFailure(e.message) || isChunkLoadFailure(e.error)) {
        reloadOnceForBadChunk();
      }
      reportClientError(e.error ?? e.message, "window.error");
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      if (isChunkLoadFailure(e.reason)) {
        reloadOnceForBadChunk();
      }
      reportClientError(e.reason, "unhandledrejection");
    };
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);
    return () => {
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
    };
  }, []);
  return null;
}
