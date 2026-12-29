import { cn } from "@/lib/utils";

type Status = "working" | "break" | "off_work" | "active" | string;

export function StatusPill({
  status,
  className,
}: {
  status: Status;
  className?: string;
}) {
  const s = String(status).toLowerCase();
  if (s === "working") {
    return (
      <span
        className={cn(
          "inline-flex h-6 items-center rounded-full border border-desk-success-border bg-desk-success-bg px-2.5 text-[11px] font-semibold text-desk-success",
          className,
        )}
      >
        Working
      </span>
    );
  }
  if (s === "break") {
    return (
      <span
        className={cn(
          "inline-flex h-6 items-center rounded-full border border-[#5a3a10] bg-[#2a1f0a] px-2.5 text-[11px] font-semibold text-desk-warning",
          className,
        )}
      >
        Break
      </span>
    );
  }
  if (s === "active") {
    return (
      <span
        className={cn(
          "inline-flex h-6 items-center gap-1.5 rounded-full px-2 text-[12px] font-medium text-desk-secondary",
          className,
        )}
      >
        <span className="h-2 w-2 rounded-full bg-desk-success" aria-hidden />
        Active
      </span>
    );
  }
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center rounded-full border border-desk-strong bg-desk-off-bg px-2.5 text-[11px] font-semibold text-desk-off-text",
        className,
      )}
    >
      Off Work
    </span>
  );
}
