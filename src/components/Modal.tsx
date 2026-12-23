"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
} from "@/components/uikit/drawer";
import { cn } from "@/lib/utils";

function useIsMobile() {
  const [mobile, setMobile] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setMobile(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return mobile;
}

const FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

const WIDTHS = {
  sm: "max-w-[440px]",
  md: "max-w-[560px]",
  lg: "max-w-[700px]",
} as const;

/** App dialog: full-screen sheet on phones, centered desk modal on desktop. */
export function Modal({
  title,
  open,
  onClose,
  children,
  wide = false,
  subtitle,
  tone = "default",
  size,
  footer,
}: {
  title: string;
  open: boolean;
  onClose: () => void;
  children: React.ReactNode;
  /** Wider desktop panel for tables / denser content. */
  wide?: boolean;
  /** Optional muted line under the title. */
  subtitle?: string;
  /** Kept for call-site compat; desk modals are always dark. */
  tone?: "default" | "dark";
  size?: keyof typeof WIDTHS;
  footer?: React.ReactNode;
}) {
  const titleId = useId();
  const mobile = useIsMobile();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [mounted, setMounted] = useState(false);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  useEffect(() => setMounted(true), []);

  const widthClass = size
    ? WIDTHS[size]
    : wide
      ? WIDTHS.lg
      : WIDTHS.md;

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

  useEffect(() => {
    if (!open || mobile) return;
    previouslyFocused.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const raf = requestAnimationFrame(() => {
      const root = document.getElementById(titleId)?.closest('[role="dialog"]');
      if (!(root instanceof HTMLElement)) return;
      const preferred = root.querySelector<HTMLElement>(
        "[autofocus], textarea, input:not([type=hidden])",
      );
      (preferred ?? root.querySelector<HTMLElement>(FOCUSABLE))?.focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      previouslyFocused.current?.focus?.();
    };
  }, [open, mobile, titleId]);

  if (mobile) {
    return (
      <Drawer
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        showSwipeHandle
      >
        <DrawerContent className="border-desk-border bg-desk-panel text-desk-text">
          <DrawerHeader className="border-b border-desk-border pb-3">
            <DrawerTitle className="text-[18px] font-bold text-desk-text">
              {title}
            </DrawerTitle>
            {subtitle ? (
              <p className="mt-0.5 text-[13px] text-desk-muted">{subtitle}</p>
            ) : null}
          </DrawerHeader>
          <div className="overflow-y-auto overscroll-contain px-4 py-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] max-h-[min(85dvh,calc(var(--vvh,100dvh)-5rem))]">
            <div className="space-y-4">{children}</div>
          </div>
          {footer ? (
            <div className="sticky bottom-0 flex justify-end gap-2 border-t border-desk-border bg-desk-alt px-4 py-3">
              {footer}
            </div>
          ) : null}
        </DrawerContent>
      </Drawer>
    );
  }

  if (!open || !mounted) return null;

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 text-desk-text">
      <button
        type="button"
        aria-label="Close"
        className="absolute inset-0 bg-black/60"
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={cn(
          "relative z-10 flex w-full max-h-[90dvh] flex-col overflow-hidden rounded-[14px] border border-desk-border bg-desk-panel shadow-lift",
          widthClass,
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-desk-border px-6 py-4">
          <div className="min-w-0">
            <h2
              id={titleId}
              className="text-[18px] font-bold leading-tight text-desk-text"
            >
              {title}
            </h2>
            {subtitle ? (
              <p className="mt-1 text-[13px] text-desk-muted">{subtitle}</p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[9px] text-desk-muted transition-colors hover:bg-desk-hover hover:text-desk-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent"
          >
            <X className="size-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-5">
          {children}
        </div>
        {footer ? (
          <div className="flex shrink-0 justify-end gap-2 border-t border-desk-border bg-desk-alt px-6 py-3">
            {footer}
          </div>
        ) : null}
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
