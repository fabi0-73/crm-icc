"use client";

import { cn } from "@/lib/utils";

export function PillTab({
  label,
  count,
  active,
  onClick,
  className,
}: {
  label: string;
  count?: number;
  active?: boolean;
  onClick?: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex h-9 items-center gap-2 rounded-full px-3.5 text-[13px] font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent",
        active
          ? "bg-desk-accent text-desk-on-accent"
          : "border border-desk-strong bg-transparent text-desk-secondary hover:text-desk-text",
        className,
      )}
    >
      <span>{label}</span>
      {count != null && (
        <span
          className={cn(
            "inline-flex min-w-[1.25rem] items-center justify-center rounded-full px-1.5 text-[11px] font-bold",
            active
              ? "bg-desk-on-accent/15 text-desk-on-accent"
              : "bg-desk-alt text-desk-muted",
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
}
