import "server-only";
import { createClient } from "@/lib/supabase/server";
import { openingBalancesPosted } from "@/lib/bank-feed";
import type { BankAccountRow, BankTransactionRow, CategoryOption, SuggestedMatch } from "./banking-client";

/** Everything the Banking views need — for all accounts, or just one when `accountId` is given. */
export async function loadBanking(tenantId: string, accountId?: string) {
  const supabase = await createClient();

  let accountsQuery = supabase.from("bank_accounts").select("*").eq("tenant_id", tenantId).order("created_at", { ascending: false });
  let linesQuery = supabase.from("bank_transactions").select("*").eq("tenant_id", tenantId).order("posted_date", { ascending: false });
  if (accountId) {
    accountsQuery = accountsQuery.eq("id", accountId);
    linesQuery = linesQuery.eq("bank_account_id", accountId);
  }

  const [{ data: bankAccounts }, { data: bankTransactions }, { data: accounts }, { data: matches }] = await Promise.all([
    accountsQuery,
    linesQuery,
    supabase
      .from("accounts")
      .select("id, code, name, type")
      .eq("tenant_id", tenantId)
      .eq("is_active", true)
      .in("type", ["expense", "revenue", "equity", "liability"])
      .order("code"),
    supabase
      .from("reconciliation_matches")
      .select("id, bank_transaction_id, matched_type, match_signals")
      .eq("tenant_id", tenantId)
      .in("status", ["proposed", "needs_review", "auto_matched"]),
  ]);

  const posted = await openingBalancesPosted(supabase, tenantId, (bankAccounts ?? []).map((a) => a.name));

  // One suggested match per bank line, described the way the user knows it.
  const lineIds = new Set((bankTransactions ?? []).map((t) => t.id));
  const suggestedMatches: Record<string, SuggestedMatch> = {};
  for (const m of matches ?? []) {
    if (!lineIds.has(m.bank_transaction_id) || suggestedMatches[m.bank_transaction_id]) continue;
    const s = (m.match_signals ?? {}) as Record<string, string | undefined>;
    const label =
      m.matched_type === "invoice_payment"
        ? `Payment for invoice ${s.invoice_number ?? ""}${s.customer_name ? ` · ${s.customer_name}` : ""}`
        : m.matched_type === "bill_payment"
          ? `Payment of bill ${s.bill_number ?? ""}${s.vendor_name ? ` · ${s.vendor_name}` : ""}`
          : m.matched_type === "expense"
            ? `Existing expense${s.memo ? ` · ${s.memo}` : ""}`
            : "Suggested match";
    suggestedMatches[m.bank_transaction_id] = { matchId: m.id, label: label.replace(/\s+/g, " ").trim() };
  }

  return {
    bankAccounts: (bankAccounts ?? []).map((a) => ({ ...a, inBooks: posted.has(a.name) })) as BankAccountRow[],
    bankTransactions: (bankTransactions ?? []) as BankTransactionRow[],
    categories: (accounts ?? []) as CategoryOption[],
    suggestedMatches,
  };
}
