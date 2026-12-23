import { cn } from "@/lib/utils";

type Variant =
  | "primary"
  | "outline"
  | "soft"
  | "danger"
  | "ghost"
  | "danger-text"
  | "secondary"
  | "destructive"
  | "icon";
type Size = "sm" | "md" | "lg" | "toolbar" | "popup" | "icon";

const VARIANTS: Record<Variant, string> = {
  primary:
    "bg-desk-accent text-desk-on-accent font-semibold hover:brightness-110",
  outline:
    "border border-desk-strong bg-transparent text-desk-text hover:bg-desk-hover",
  soft:
    "border border-desk-accent-border bg-desk-accent-soft text-desk-accent-text hover:brightness-110",
  danger: "bg-desk-danger text-white font-semibold hover:brightness-110",
  ghost: "bg-transparent text-desk-muted hover:bg-desk-hover hover:text-desk-text",
  "danger-text":
    "bg-transparent text-desk-danger-text hover:bg-desk-danger-soft",
  /* Back-compat aliases */
  secondary:
    "border border-desk-strong bg-transparent text-desk-text hover:bg-desk-hover",
  destructive: "bg-desk-danger text-white font-semibold hover:brightness-110",
  icon: "bg-transparent text-desk-secondary hover:bg-desk-hover hover:text-desk-text",
};

const SIZES: Record<Size, string> = {
  sm: "h-9 px-3 text-[12px] rounded-[9px]",
  md: "h-10 px-4 text-[13px] rounded-[9px]",
  lg: "h-11 px-4 text-[14px] rounded-[9px]",
  toolbar: "h-9 px-3 text-[13px] rounded-[9px]",
  popup: "h-11 px-4 text-[14px] rounded-[9px]",
  icon: "h-10 w-10 p-0 rounded-[9px]",
};

export function buttonClasses(
  variant: Variant = "primary",
  size: Size = "md",
) {
  return cn(
    "inline-flex items-center justify-center gap-1.5 font-medium transition-[filter,background-color,color,transform] active:translate-y-px focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent disabled:pointer-events-none disabled:opacity-50",
    VARIANTS[variant],
    SIZES[size],
  );
}

export function Button({
  variant = "primary",
  size = "md",
  className = "",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
  size?: Size;
}) {
  const resolvedSize =
    variant === "icon" && size === "md" ? "icon" : size;
  return (
    <button
      {...props}
      className={cn(buttonClasses(variant, resolvedSize), className)}
    />
  );
}
