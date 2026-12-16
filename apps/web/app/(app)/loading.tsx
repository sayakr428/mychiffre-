/**
 * Shown the instant a page inside the app is clicked, while its data loads on the server.
 * The sidebar and header stay put; only the page area swaps to this skeleton.
 */
function Bar({ className }: { className: string }) {
  return <div className={`animate-pulse rounded-md bg-muted ${className}`} />;
}

export default function Loading() {
  return (
    <div className="space-y-6" role="status" aria-label="Loading">
      <div className="space-y-2">
        <Bar className="h-7 w-48" />
        <Bar className="h-4 w-72" />
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="space-y-3 rounded-xl border border-border bg-card p-4">
            <Bar className="h-3.5 w-20" />
            <Bar className="h-6 w-28" />
          </div>
        ))}
      </div>

      <div className="space-y-3 rounded-xl border border-border bg-card p-5">
        <Bar className="h-4 w-40" />
        {Array.from({ length: 6 }, (_, i) => (
          <Bar key={i} className="h-9 w-full" />
        ))}
      </div>
    </div>
  );
}
