"use server";

import { createClient } from "@/lib/supabase/server";
import { loadTenantContext } from "@/lib/tenant/data";
import { todayISO } from "@/lib/dates";
import { getOverdueInvoicesAlert } from "@/lib/dashboard-queries";

export type AiPanelData = {
  overdueInvoices: { count: number; amount: number };
  unpaidBills: { count: number; amount: number };
  unmatchedBankLines: number;
  monthExpenses: number;
  activity: { id: string; text: string; status: string; at: string }[];
};

/** Counts and recent activity for the AI chat's "Automation & Activity" panel. */
export async function getAiPanelDataAction(): Promise<AiPanelData | null> {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) return null;
  const supabase = await createClient();
  const today = todayISO();
  const monthStart = `${today.slice(0, 7)}-01`;

  const [overdue, bills, bank, expenses, actions] = await Promise.all([
    getOverdueInvoicesAlert(activeTenantId),
    supabase.from("bills").select("balance_due").eq("tenant_id", activeTenantId).in("status", ["open", "scheduled", "partial"]),
    supabase.from("bank_transactions").select("id", { count: "exact", head: true }).eq("tenant_id", activeTenantId).eq("status", "unmatched"),
    supabase
      .from("journal_entry_lines")
      .select("debit, credit, account:accounts!inner(type), journal_entry:journal_entries!inner(entry_date, tenant_id, status)")
      .eq("journal_entry.tenant_id", activeTenantId)
      .eq("journal_entry.status", "posted")
      .eq("account.type", "expense")
      .gte("journal_entry.entry_date", monthStart)
      .lte("journal_entry.entry_date", today),
    supabase
      .from("agent_actions")
      .select("id, agent_name, module, proposed_action, status, created_at")
      .eq("tenant_id", activeTenantId)
      .order("created_at", { ascending: false })
      .limit(8),
  ]);

  const billRows = (bills.data ?? []) as { balance_due: number | null }[];
  const expenseRows = (expenses.data ?? []) as unknown as { debit: number; credit: number }[];
  const actionRows = (actions.data ?? []) as {
    id: string;
    agent_name: string;
    module: string;
    proposed_action: { summary?: string; description?: string } | null;
    status: string;
    created_at: string;
  }[];

  return {
    overdueInvoices: { count: overdue.count, amount: overdue.totalAmount },
    unpaidBills: { count: billRows.length, amount: billRows.reduce((s, b) => s + Number(b.balance_due || 0), 0) },
    unmatchedBankLines: bank.count ?? 0,
    monthExpenses: expenseRows.reduce((s, r) => s + Number(r.debit || 0) - Number(r.credit || 0), 0),
    activity: actionRows.map((a) => ({
      id: a.id,
      text:
        a.proposed_action?.summary ||
        a.proposed_action?.description ||
        `${a.agent_name.replace(/_/g, " ").replace(/\bagent\b/i, "").trim() || "Agent"} · ${a.module}`,
      status: a.status,
      at: a.created_at,
    })),
  };
}
