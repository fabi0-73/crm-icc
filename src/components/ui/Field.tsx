import { cn } from "@/lib/utils";

/** The one form-control treatment used everywhere. */
export const CONTROL =
  "w-full h-11 rounded-[9px] border border-desk-border bg-desk-input px-3.5 text-[14px] text-desk-text placeholder:text-desk-placeholder transition-[border-color,box-shadow] focus:border-desk-accent focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-desk-accent disabled:opacity-50 sm:text-[14px]";

export function Label({
  className = "",
  ...props
}: React.LabelHTMLAttributes<HTMLLabelElement>) {
  return (
    <label
      {...props}
      className={cn(
        "mb-1.5 block text-[12px] font-semibold text-desk-secondary",
        className,
      )}
    />
  );
}

export function HelpText({
  className = "",
  ...props
}: React.HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p
      {...props}
      className={cn("mt-1.5 text-[12px] text-desk-muted", className)}
    />
  );
}

export function Input({
  className = "",
  ...props
}: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cn(CONTROL, className)} />;
}

export function Select({
  className = "",
  ...props
}: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cn(CONTROL, className)} />;
}

export function Textarea({
  className = "",
  ...props
}: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      className={cn(CONTROL, "h-auto min-h-[88px] py-2.5", className)}
    />
  );
}
