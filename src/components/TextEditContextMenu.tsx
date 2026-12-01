"use client";

import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { ClipboardPaste, Copy, Scissors } from "lucide-react";

type Field = HTMLInputElement | HTMLTextAreaElement;

type MenuState = {
  x: number;
  y: number;
  field: Field | null;
  selectedText: string;
  canCut: boolean;
  canCopy: boolean;
  canPaste: boolean;
};

function isEditableField(el: Element | null): el is Field {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return !el.disabled && !el.readOnly;
  if (el instanceof HTMLInputElement) {
    if (el.disabled || el.readOnly) return false;
    const type = (el.type || "text").toLowerCase();
    return ![
      "button",
      "checkbox",
      "color",
      "file",
      "hidden",
      "image",
      "radio",
      "range",
      "reset",
      "submit",
    ].includes(type);
  }
  return false;
}

function fieldSelection(el: Field): string {
  const start = el.selectionStart ?? 0;
  const end = el.selectionEnd ?? 0;
  return el.value.slice(start, end);
}

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ok = document.execCommand("copy");
      return ok;
    } catch {
      return false;
    }
  }
}

async function readClipboard(): Promise<string | null> {
  try {
    return await navigator.clipboard.readText();
  } catch {
    return null;
  }
}

function insertAtCaret(el: Field, text: string) {
  el.focus();
  // insertText fires a real input event React controlled fields listen to.
  const ok = document.execCommand("insertText", false, text);
  if (ok) return;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? el.value.length;
  el.setRangeText(text, start, end, "end");
  el.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      inputType: "insertFromPaste",
      data: text,
    })
  );
}

function deleteSelection(el: Field) {
  el.focus();
  const ok = document.execCommand("delete");
  if (ok) return;
  const start = el.selectionStart ?? 0;
  const end = el.selectionEnd ?? 0;
  if (start === end) return;
  el.setRangeText("", start, end, "end");
  el.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      inputType: "deleteContent",
    })
  );
}

/**
 * In-app right-click menu for Copy / Cut / Paste. The Windows desktop shell
 * and some webviews hide or strip the native browser menu; this restores
 * the actions people expect on inputs and selected text.
 */
export function TextEditContextMenu() {
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);

  const close = useCallback(() => setMenu(null), []);

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      // Leave custom app menus / media alone.
      if (target.closest("[data-no-text-context-menu]")) return;

      const field = target.closest("input, textarea");
      const editable = isEditableField(field);
      const selectedInField = editable ? fieldSelection(field) : "";
      const pageSelection = window.getSelection()?.toString() ?? "";
      const selectedText = selectedInField || pageSelection;

      if (!editable && !selectedText.trim()) return;

      e.preventDefault();
      e.stopPropagation();

      const pad = 8;
      const width = 168;
      const height = 132;
      const x = Math.min(
        Math.max(pad, e.clientX),
        window.innerWidth - width - pad
      );
      const y = Math.min(
        Math.max(pad, e.clientY),
        window.innerHeight - height - pad
      );

      setMenu({
        x,
        y,
        field: editable ? field : null,
        selectedText,
        canCut: Boolean(editable && selectedInField),
        canCopy: Boolean(selectedText),
        canPaste: Boolean(editable),
      });
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onScroll = () => close();

    document.addEventListener("contextmenu", onContextMenu, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [close]);

  if (!mounted || !menu) return null;

  const run = async (action: "copy" | "cut" | "paste") => {
    const { field, selectedText } = menu;
    if (action === "copy") {
      if (field && fieldSelection(field)) {
        field.focus();
        document.execCommand("copy");
        await writeClipboard(fieldSelection(field));
      } else if (selectedText) {
        await writeClipboard(selectedText);
      }
    } else if (action === "cut" && field) {
      const text = fieldSelection(field);
      if (text) {
        await writeClipboard(text);
        deleteSelection(field);
      }
    } else if (action === "paste" && field) {
      field.focus();
      // Prefer execCommand paste (works in some shells without clipboard perm).
      const pasted = document.execCommand("paste");
      if (!pasted) {
        const text = await readClipboard();
        if (text != null) insertAtCaret(field, text);
      }
    }
    close();
  };

  return createPortal(
    <div className="fixed inset-0 z-[200]" onMouseDown={close}>
      <div
        role="menu"
        aria-label="Edit"
        style={{ left: menu.x, top: menu.y }}
        className="absolute w-[168px] overflow-hidden rounded-xl border border-line bg-paper py-1 text-ink shadow-lift"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          role="menuitem"
          disabled={!menu.canCut}
          onClick={() => void run("cut")}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] hover:bg-mist disabled:opacity-40"
        >
          <Scissors className="size-4 text-muted" />
          Cut
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={!menu.canCopy}
          onClick={() => void run("copy")}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] hover:bg-mist disabled:opacity-40"
        >
          <Copy className="size-4 text-muted" />
          Copy
        </button>
        <button
          type="button"
          role="menuitem"
          disabled={!menu.canPaste}
          onClick={() => void run("paste")}
          className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-[14px] hover:bg-mist disabled:opacity-40"
        >
          <ClipboardPaste className="size-4 text-muted" />
          Paste
        </button>
      </div>
    </div>,
    document.body
  );
}
