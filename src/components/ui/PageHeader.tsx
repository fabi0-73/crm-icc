/** Standard top bar for list/admin screens. */
export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex h-16 items-center justify-between gap-3 border-b border-desk-border bg-desk-alt px-4 pt-[env(safe-area-inset-top)]">
      <div className="min-w-0">
        <h1 className="truncate text-[18px] font-bold text-desk-text sm:text-[20px]">
          {title}
        </h1>
        {subtitle && (
          <p className="truncate text-[13px] text-desk-muted">{subtitle}</p>
        )}
      </div>
      {actions}
    </div>
  );
}
