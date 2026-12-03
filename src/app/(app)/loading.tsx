export default function Loading() {
  return (
    <div
      className="flex h-full items-center justify-center bg-paper"
      role="status"
      aria-label="Loading"
    >
      <div className="h-6 w-6 animate-spin rounded-full border-2 border-brand-600 border-t-transparent" />
    </div>
  );
}
