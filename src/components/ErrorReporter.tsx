"use client";

import { useEffect } from "react";
import { isChunkLoadFailure, recoverFromChunkError, reportClientError } from "@/lib/client-errors";

export function ErrorReporter() {
  useEffect(() => {
    const onError = (e: ErrorEvent) => {
      // Harmless browser chatter, not a crash.
      if (/ResizeObserver loop/.test(e.message)) return;
      if (isChunkLoadFailure(e.message) || isChunkLoadFailure(e.error)) {
        void recoverFromChunkError(e.error ?? e.message);
      }
      reportClientError(e.error ?? e.message, "window.error");
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      if (isChunkLoadFailure(e.reason)) {
        void recoverFromChunkError(e.reason);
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
