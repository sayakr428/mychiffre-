import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@/lib/supabase/server";
import { loadTenantContext } from "@/lib/tenant/data";
import { runBooksHealthCheck, type CheckStatus } from "@/lib/health-check";

const BADGE: Record<CheckStatus, { label: string; className: string }> = {
  pass: { label: "OK", className: "bg-positive/10 text-positive" },
  warn: { label: "Check", className: "bg-warning/10 text-warning" },
  fail: { label: "Wrong", className: "bg-destructive/10 text-destructive" },
};

/** Books health: every number the app shows, recomputed from the raw records and cross-checked. */
export default async function HealthPage() {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) return <div className="p-8 text-center text-muted-foreground">No active workspace</div>;

  const supabase = await createClient();
  const report = await runBooksHealthCheck(supabase, activeTenantId);

  // Local development only: keep the latest report on disk so it can be reviewed outside the browser.
  if (process.env.NODE_ENV === "development") {
    await writeFile(join(tmpdir(), "mychiffre-health-report.json"), JSON.stringify(report, null, 2)).catch(() => {});
  }

  const areas = [...new Set(report.checks.map((c) => c.area))];

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="font-heading text-2xl font-semibold tracking-tight text-foreground">Books health</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every number in MyChiffre recomputed from your records and cross-checked — ledger, bank, invoices, bills and reports.
        </p>
        <div className="mt-4 flex flex-wrap gap-2 text-xs font-medium">
          <span className="rounded-full bg-positive/10 px-3 py-1 text-positive">{report.summary.pass} OK</span>
          <span className="rounded-full bg-warning/10 px-3 py-1 text-warning">{report.summary.warn} to check</span>
          <span className="rounded-full bg-destructive/10 px-3 py-1 text-destructive">{report.summary.fail} wrong</span>
        </div>
      </div>

      {areas.map((area) => (
        <section key={area} className="space-y-2">
          <h2 className="font-heading text-sm font-semibold text-foreground">{area}</h2>
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-card">
            {report.checks
              .filter((c) => c.area === area)
              .map((c) => (
                <div key={c.id} className="px-4 py-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-foreground">{c.title}</div>
                      <div className="mt-0.5 text-xs text-muted-foreground">{c.detail}</div>
                    </div>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${BADGE[c.status].className}`}>{BADGE[c.status].label}</span>
                  </div>
                  {c.items && c.items.length > 0 && c.status !== "pass" && (
                    <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                      {c.items.map((item) => (
                        <li key={item}>· {item}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
          </div>
        </section>
      ))}

      <p className="text-[11px] text-muted-foreground">Checked {new Date(report.generatedAt).toLocaleString()}.</p>
    </div>
  );
}
