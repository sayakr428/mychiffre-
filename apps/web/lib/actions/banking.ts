"use server";

import { revalidatePath } from "next/cache";
import { createClient, getCurrentUser } from "@/lib/supabase/server";
import { loadTenantContext } from "@/lib/tenant/data";
import { generateDemoBankTransactions } from "@/lib/plaid";
import { runRuleBasedMatcherForTenant } from "@/lib/reconciliation-engine";
import { addBankLine, postOpeningBalance, suggestCategories, type BankLineChoice } from "@/lib/bank-feed";

/** Pages that show anything posted to the books. */
function revalidateBooks() {
  revalidatePath("/banking", "layout"); // the account pages under /banking too
  for (const path of ["/reconciliation", "/overview", "/expenses", "/sales", "/transactions", "/reports", "/cpa/journal-entries"]) {
    revalidatePath(path);
  }
}

export async function createBankAccountAction(payload: {
  name: string;
  institutionName?: string;
  accountType?: string;
  /** today's balance at the bank; defaults to the sandbox's $10,000 */
  currentBalance?: number;
}) {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) {
    throw new Error("No active workspace selected");
  }

  const supabase = await createClient();
  const { data: bankAcc, error } = await supabase
    .from("bank_accounts")
    .insert({
      tenant_id: activeTenantId,
      name: payload.name,
      institution_name: payload.institutionName || "Plaid Sandbox Bank",
      account_type: payload.accountType || "checking",
      current_balance: Number.isFinite(payload.currentBalance) ? Math.round(payload.currentBalance! * 100) / 100 : 10000,
      last_synced_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (error || !bankAcc) {
    throw new Error(`Failed to create bank account: ${error?.message}`);
  }

  // Automatically insert demo sandbox transactions
  const demoTxList = generateDemoBankTransactions(payload.name);
  const txRows = demoTxList.map((tx) => ({
    tenant_id: activeTenantId,
    bank_account_id: bankAcc.id,
    ...tx,
  }));

  const { error: txError } = await supabase.from("bank_transactions").insert(txRows);
  if (txError) {
    throw new Error(`Bank account created, but its transactions couldn't be imported: ${txError.message}`);
  }

  // Trigger rule-based matching engine
  await runRuleBasedMatcherForTenant(activeTenantId);

  // The account's starting balance goes into the books straight away; its feed lines wait for review.
  const opening = await postOpeningBalance(supabase, activeTenantId, bankAcc.id);

  revalidateBooks();
  return { success: true, bankAccountId: bankAcc.id, openingError: opening.error };
}

export async function syncBankTransactionsAction() {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) {
    throw new Error("No active workspace selected");
  }

  // Execute rule matcher across all unmatched transactions
  const result = await runRuleBasedMatcherForTenant(activeTenantId);

  revalidatePath("/banking");
  revalidatePath("/reconciliation");
  return { success: true, matchesCreated: result.matchesCreated };
}

/** Confirms a suggested match. If the invoice/bill is still open, its payment is recorded too. */
export async function approveReconciliationMatchAction(matchId: string) {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) {
    throw new Error("No active workspace selected");
  }
  const user = await getCurrentUser();
  if (!user) throw new Error("Your session has ended. Sign in again.");

  const supabase = await createClient();
  const { data: match } = await supabase
    .from("reconciliation_matches")
    .select("bank_transaction_id")
    .eq("id", matchId)
    .eq("tenant_id", activeTenantId)
    .maybeSingle();
  if (!match) throw new Error("Reconciliation match not found");

  const { error } = await addBankLine(supabase, activeTenantId, user.id, match.bank_transaction_id, { kind: "match", matchId });
  if (error) throw new Error(error);

  revalidateBooks();
  return { success: true };
}

export async function rejectReconciliationMatchAction(matchId: string) {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) {
    throw new Error("No active workspace selected");
  }

  const supabase = await createClient();
  const { data: userData } = await supabase.auth.getUser();

  await supabase
    .from("reconciliation_matches")
    .update({
      status: "rejected",
      reviewed_by: userData.user?.id,
      reviewed_at: new Date().toISOString(),
    })
    .eq("id", matchId);

  revalidatePath("/banking");
  revalidatePath("/reconciliation");
  return { success: true };
}

export type BankLineInput = { txId: string; choice: BankLineChoice };

/** Adds reviewed bank lines to the books, one after another. Stops at the first failure. */
export async function addBankLinesAction(items: BankLineInput[]): Promise<{ added: number; error: string | null }> {
  const { activeTenantId } = await loadTenantContext();
  const user = await getCurrentUser();
  if (!activeTenantId || !user) return { added: 0, error: "Your session has ended. Sign in again." };

  const supabase = await createClient();
  let added = 0;
  let error: string | null = null;
  for (const item of items.slice(0, 100)) {
    const result = await addBankLine(supabase, activeTenantId, user.id, item.txId, item.choice);
    if (result.error) {
      error = result.error;
      break;
    }
    added++;
  }
  if (added > 0) revalidateBooks();
  return { added, error };
}

/** For bank accounts added before opening balances were posted automatically. */
export async function postOpeningBalanceAction(bankAccountId: string): Promise<{ error: string | null }> {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) return { error: "No active workspace selected" };
  const supabase = await createClient();
  const result = await postOpeningBalance(supabase, activeTenantId, bankAccountId);
  if (!result.error) revalidateBooks();
  return result;
}

/** Vita's suggested category per unmatched bank line: { [bankTransactionId]: accountId }. */
export async function suggestBankCategoriesAction(): Promise<Record<string, string>> {
  const { activeTenantId } = await loadTenantContext();
  if (!activeTenantId) return {};
  const supabase = await createClient();
  return suggestCategories(supabase, activeTenantId);
}
