"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from "@/components/uikit/drawer";

function useIsMobile() {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 639px)");
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return mobile;
}

const FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** App dialog: swipeable bottom drawer on phones, centered panel on
 *  desktop. Same `title/open/onClose/children` contract everywhere. */
export function Modal({
  title,
  open,
  onClose,
  children,
  wide = false,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  /** Wider desktop panel for tables / denser content. */
  wide?: boolean;
}) {
  const titleId = useId();
  const mobile = useIsMobile();
  // Keep a stable callback so typing inside the dialog (parent re-renders
  // with a fresh onClose) does not re-run the focus effect and steal caret.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Portal target. Until mounted this is null and the desktop branch
  // renders nothing (the mobile Drawer portals itself), which is correct
  // for SSR and the first paint.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!open || mobile) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const root = document.getElementById(titleId)?.closest('[role="dialog"]');
      if (!(root instanceof HTMLElement)) return;
      const focusable = root.querySelectorAll<HTMLElement>(FOCUSABLE);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, mobile, titleId]);

  // Focus once when the dialog opens — never again on parent re-renders.
  useEffect(() => {
    if (!open || mobile) return;
    const raf = requestAnimationFrame(() => {
      const root = document.getElementById(titleId)?.closest('[role="dialog"]');
      if (!(root instanceof HTMLElement)) return;
      const preferred = root.querySelector<HTMLElement>(
        "[autofocus], textarea, input:not([type=hidden])",
      );
      (preferred ?? root.querySelector<HTMLElement>(FOCUSABLE))?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [open, mobile, titleId]);

  if (mobile) {
    // Auto-height drawers + flex-1/min-h-0 collapse the body to 0 on iOS/
    // Android. Size by content up to a tall max, then scroll.
    return (
      <Drawer
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        showSwipeHandle
      >
        <DrawerContent className="bg-paper text-ink">
          <DrawerHeader className="pb-2">
            <DrawerTitle className="text-[16px] font-semibold text-ink">
              {title}
            </DrawerTitle>
          </DrawerHeader>
          <div
            className={`overflow-y-auto overscroll-contain px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] ${
              wide
                ? "max-h-[min(85dvh,calc(var(--vvh,100dvh)-5rem))]"
                : "max-h-[min(70dvh,calc(var(--vvh,100dvh)-8rem))]"
            }`}
          >
            {children}
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  if (!open || !mounted) return null;

  // Portalled to <body>: rendered inline, the panel sat inside the
  // sidebar's dark, `text-white` stacking context, so its contents drew
  // white-on-white (the "invisible text" when creating a group) and the
  // panel layered beneath fixed app overlays. At the body root it owns a
  // clean context and inherits the app's default ink text colour.
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 text-ink">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-ink/50 backdrop-blur-sm"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`relative z-10 w-full rounded-2xl bg-paper shadow-lift max-h-[90dvh] overflow-y-auto ${
          wide ? "max-w-3xl" : "max-w-md"
        }`}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 id={titleId} className="text-[15px] font-semibold text-ink">
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-2 py-1 text-sm text-muted hover:bg-mist hover:text-ink"
          >
            Close
          </button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function useModal(initial = false) {
  const [open, setOpen] = useState(initial);
  return {
    open,
    openModal: () => setOpen(true),
    closeModal: () => setOpen(false),
    setOpen,
  };
}
