import { cn } from "@/lib/utils";

export function Badge({
  count,
  className,
}: {
  count: number;
  className?: string;
}) {
  if (!count || count <= 0) return null;
  const label = count > 99 ? "99+" : String(count);
  return (
    <span
      className={cn(
        "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-desk-accent px-1 text-[11px] font-bold text-desk-on-accent",
        className,
      )}
    >
      {label}
    </span>
  );
}
