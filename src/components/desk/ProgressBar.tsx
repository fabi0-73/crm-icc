import { cn } from "@/lib/utils";

export function ProgressBar({
  value,
  tone = "accent",
  className,
}: {
  /** 0–100 */
  value: number;
  tone?: "accent" | "warning";
  className?: string;
}) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div
      className={cn("h-[5px] w-full overflow-hidden rounded-full bg-desk-strong", className)}
      role="progressbar"
      aria-valuenow={Math.round(pct)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width]",
          tone === "warning" ? "bg-desk-warning" : "bg-desk-accent",
        )}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}
