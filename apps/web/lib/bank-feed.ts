import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { friendlyDbError } from "@/lib/db-errors";
import { callModel } from "@/lib/agent/nvidia";

/**
 * Turning the bank feed into bookkeeping. A bank line is just raw data until it's added to
 * the books — as an expense, as income, or as the payment of an invoice/bill it matches.
 * Adding it posts through the same RPCs as the forms, so it then shows on Expenses,
 * Overview, Transactions and Reports like anything else. The books' 1000 Cash account
 * stands in for the bank (every posting RPC pays from / deposits into it).
 */

type Db = SupabaseClient;
export type BankLineChoice = { kind: "category"; accountId: string } | { kind: "match"; matchId: string } | { kind: "exclude" };

const OPENING_MEMO = (name: string) => `Opening balance · ${name}`;
/** Bank descriptions that settle an invoice or bill — these are matched, never categorized as new income/expense. */
const SETTLES_DOCUMENT = /\b(invoice|inv\s*#|bill)\b/i;
const round2 = (n: number) => Math.round(n * 100) / 100;
const dayBefore = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

async function accountIdByCode(db: Db, tenantId: string, code: string) {
  const { data } = await db.from("accounts").select("id").eq("tenant_id", tenantId).eq("code", code).maybeSingle();
  return (data?.id as string | undefined) ?? null;
}

/** Bank accounts whose opening balance is already in the books (matched by the entry's memo). */
export async function openingBalancesPosted(db: Db, tenantId: string, names: string[]): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const { data } = await db
    .from("journal_entries")
    .select("memo")
    .eq("tenant_id", tenantId)
    .in("memo", names.map(OPENING_MEMO));
  const posted = new Set((data ?? []).map((r) => r.memo as string));
  return new Set(names.filter((n) => posted.has(OPENING_MEMO(n))));
}

/**
 * Puts a bank account's starting point in the books: the bank balance minus everything in its
 * feed, dated the day before the first line (Dr Cash / Cr Opening Balance Equity). Once every feed
 * line is added too, Cash in the books equals the bank balance.
 */
export async function postOpeningBalance(db: Db, tenantId: string, bankAccountId: string): Promise<{ error: string | null }> {
  const { data: acct } = await db
    .from("bank_accounts")
    .select("id, name, current_balance")
    .eq("tenant_id", tenantId)
    .eq("id", bankAccountId)
    .maybeSingle();
  if (!acct) return { error: "Bank account not found." };
  if ((await openingBalancesPosted(db, tenantId, [acct.name])).size > 0) return { error: null };

  const { data: lines } = await db.from("bank_transactions").select("amount, posted_date").eq("bank_account_id", acct.id);
  const feedTotal = (lines ?? []).reduce((s, l) => s + Number(l.amount), 0);
  const opening = round2(Number(acct.current_balance || 0) - feedTotal);
  if (opening === 0) return { error: null };
  const first = (lines ?? []).map((l) => l.posted_date as string).sort()[0];
  const entryDate = first ? dayBefore(first) : new Date().toISOString().slice(0, 10);

  const cashId = await accountIdByCode(db, tenantId, "1000");
  if (!cashId) return { error: "This workspace has no 1000 Cash account." };
  let equityId = await accountIdByCode(db, tenantId, "3020");
  if (!equityId) {
    const { data: created, error } = await db
      .from("accounts")
      .insert({ tenant_id: tenantId, code: "3020", name: "Opening Balance Equity", type: "equity" })
      .select("id")
      .single();
    if (error || !created) return { error: `Couldn't create the Opening Balance Equity account: ${error ? friendlyDbError(error) : ""}` };
    equityId = created.id as string;
  }

  const amount = Math.abs(opening);
  const { error } = await db.rpc("post_manual_journal_entry", {
    p_tenant_id: tenantId,
    p_entry_date: entryDate,
    p_memo: OPENING_MEMO(acct.name),
    p_lines:
      opening > 0
        ? [
            { accountId: cashId, debit: amount, credit: 0, memo: null },
            { accountId: equityId, debit: 0, credit: amount, memo: null },
          ]
        : [
            { accountId: equityId, debit: amount, credit: 0, memo: null },
            { accountId: cashId, debit: 0, credit: amount, memo: null },
          ],
  });
  return { error: error ? friendlyDbError(error) : null };
}

async function settle(db: Db, tenantId: string, txId: string, userId: string, match: { type: string; id: string | null; signals?: Record<string, unknown> }, matchId?: string) {
  const now = new Date().toISOString();
  if (matchId) {
    await db.from("reconciliation_matches").update({ status: "approved", reviewed_by: userId, reviewed_at: now }).eq("id", matchId);
  } else {
    await db.from("reconciliation_matches").insert({
      tenant_id: tenantId,
      bank_transaction_id: txId,
      matched_type: match.type,
      matched_id: match.id,
      confidence_score: 1,
      match_signals: match.signals ?? {},
      status: "approved",
      created_by_agent: false,
      reviewed_by: userId,
      reviewed_at: now,
    });
  }
  // Any other suggestion for this line is now moot.
  let others = db
    .from("reconciliation_matches")
    .update({ status: "rejected", reviewed_by: userId, reviewed_at: now })
    .eq("bank_transaction_id", txId)
    .in("status", ["proposed", "needs_review", "auto_matched"]);
  if (matchId) others = others.neq("id", matchId);
  await others;
  await db.from("bank_transactions").update({ status: "matched" }).eq("id", txId);
}

/** Adds one bank line to the books (or excludes it, e.g. a transfer between your own accounts). */
export async function addBankLine(db: Db, tenantId: string, userId: string, txId: string, choice: BankLineChoice): Promise<{ error: string | null }> {
  const { data: tx } = await db
    .from("bank_transactions")
    .select("id, amount, posted_date, description, status")
    .eq("tenant_id", tenantId)
    .eq("id", txId)
    .maybeSingle();
  if (!tx) return { error: "Bank transaction not found." };
  if (tx.status !== "unmatched") return { error: "This line is already in your books." };
  const amount = round2(Math.abs(Number(tx.amount)));
  const moneyIn = Number(tx.amount) > 0;

  if (choice.kind === "exclude") {
    await db.from("bank_transactions").update({ status: "excluded" }).eq("id", tx.id);
    return { error: null };
  }

  if (choice.kind === "category") {
    const { data: acct } = await db.from("accounts").select("id, type").eq("tenant_id", tenantId).eq("id", choice.accountId).maybeSingle();
    if (!acct) return { error: "Choose a category." };

    if (!moneyIn) {
      if (acct.type !== "expense") return { error: "Money going out needs an expense category." };
      const { data: expenseId, error } = await db.rpc("post_expense_created", {
        p_tenant_id: tenantId,
        p_contact_id: null,
        p_expense_date: tx.posted_date,
        p_amount: amount,
        p_account_id: acct.id,
        p_payment_method: "bank_transfer",
        p_memo: tx.description,
      });
      if (error) return { error: friendlyDbError(error) };
      await settle(db, tenantId, tx.id, userId, { type: "expense", id: expenseId as string, signals: { source: "categorized", account_id: acct.id } });
      return { error: null };
    }

    if (!["revenue", "equity", "liability"].includes(acct.type)) return { error: "Money coming in needs an income (or equity/loan) account." };
    const cashId = await accountIdByCode(db, tenantId, "1000");
    if (!cashId) return { error: "This workspace has no 1000 Cash account." };
    const { data: entryId, error } = await db.rpc("post_manual_journal_entry", {
      p_tenant_id: tenantId,
      p_entry_date: tx.posted_date,
      p_memo: tx.description,
      p_lines: [
        { accountId: cashId, debit: amount, credit: 0, memo: null },
        { accountId: acct.id, debit: 0, credit: amount, memo: null },
      ],
    });
    if (error) return { error: friendlyDbError(error) };
    await settle(db, tenantId, tx.id, userId, { type: "journal_entry", id: entryId as string, signals: { source: "categorized", account_id: acct.id } });
    return { error: null };
  }

  // A suggested match: confirming it records the payment if the document is still open.
  const { data: match } = await db
    .from("reconciliation_matches")
    .select("id, matched_type, matched_id, status")
    .eq("tenant_id", tenantId)
    .eq("id", choice.matchId)
    .eq("bank_transaction_id", tx.id)
    .maybeSingle();
  if (!match || !match.matched_id) return { error: "That match no longer exists." };

  if (match.matched_type === "invoice_payment") {
    const { data: inv } = await db.from("invoices").select("id, contact_id, balance_due, status, invoice_number").eq("id", match.matched_id).maybeSingle();
    if (!inv) return { error: "The matched invoice no longer exists." };
    const due = round2(Number(inv.balance_due || 0));
    if (due > 0) {
      if (inv.status === "draft") return { error: `Invoice ${inv.invoice_number} is still a draft — issue it first, then confirm the match.` };
      const { error } = await db.rpc("post_payment_received", {
        p_tenant_id: tenantId,
        p_contact_id: inv.contact_id,
        p_payment_date: tx.posted_date,
        p_amount: amount,
        p_method: "bank_transfer",
        p_reference: tx.description.slice(0, 120),
        p_stripe_payment_intent_id: null,
        p_applications: [{ invoiceId: inv.id, amount: Math.min(amount, due) }],
      });
      if (error) return { error: friendlyDbError(error) };
    }
    // Already paid: the payment is in the books; the bank line just confirms it.
  } else if (match.matched_type === "bill_payment") {
    const { data: bill } = await db.from("bills").select("id, vendor_id, balance_due").eq("id", match.matched_id).maybeSingle();
    if (!bill) return { error: "The matched bill no longer exists." };
    const due = round2(Number(bill.balance_due || 0));
    if (due > 0) {
      const { error } = await db.rpc("pay_vendor_bills", {
        p_tenant_id: tenantId,
        p_vendor_id: bill.vendor_id,
        p_payment_date: tx.posted_date,
        p_amount: Math.min(amount, due),
        p_method: "bank_transfer",
        p_reference: tx.description.slice(0, 120),
        p_applications: [{ billId: bill.id, amount: Math.min(amount, due) }],
      });
      if (error) return { error: friendlyDbError(error) };
    }
  }
  // "expense" (and anything else) is already in the books — confirming just reconciles it.
  await settle(db, tenantId, tx.id, userId, { type: match.matched_type, id: match.matched_id }, match.id);
  return { error: null };
}

/**
 * Vita's suggested category for each bank line that has no match yet: one fast model call
 * for the whole batch, validated against the workspace's real accounts. Lines it isn't sure
 * about are left out rather than guessed.
 */
export async function suggestCategories(db: Db, tenantId: string): Promise<Record<string, string>> {
  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) return {};
  const [{ data: lines }, { data: accounts }] = await Promise.all([
    db.from("bank_transactions").select("id, amount, description").eq("tenant_id", tenantId).eq("status", "unmatched").limit(60),
    db.from("accounts").select("id, code, name, type").eq("tenant_id", tenantId).eq("is_active", true).in("type", ["expense", "revenue"]).order("code"),
  ]);
  if (!lines?.length || !accounts?.length) return {};

  // Short handles keep the prompt small and stop the model inventing ids.
  const acctList = accounts.map((a, i) => ({ ref: `a${i}`, ...a }));
  const lineList = lines.map((l, i) => ({ ref: `t${i}`, ...l }));
  const prompt =
    `Categorize each bank transaction for a small business's books.\n` +
    `Negative amounts are money out → pick an EXPENSE account. Positive amounts are money in → pick a REVENUE account.\n` +
    `If you can't tell with reasonable confidence, use null.\n` +
    // Booking these as revenue/expense would count them twice — they settle an existing invoice or bill.
    `A line that is a customer paying an invoice, or a payment of a supplier bill, gets null: it must be matched to that invoice/bill, not categorized.\n\n` +
    `Accounts:\n${acctList.map((a) => `${a.ref} ${a.type} ${a.code} ${a.name}`).join("\n")}\n\n` +
    `Transactions:\n${lineList.map((l) => `${l.ref} ${Number(l.amount).toFixed(2)} ${l.description}`).join("\n")}\n\n` +
    `Reply with only JSON: {"t0":"a3","t1":null,...}`;

  const result = await callModel(apiKey, 0, { messages: [{ role: "user", content: prompt }], temperature: 0, max_tokens: 800 });
  if (!result.ok) return {};
  const text = String(result.payload.choices?.[0]?.message?.content ?? "");
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const l of lineList) {
    // Never suggest a category for something that reads like an invoice/bill payment, whatever the model says.
    if (SETTLES_DOCUMENT.test(l.description)) continue;
    const acct = acctList.find((a) => a.ref === parsed[l.ref]);
    if (!acct) continue;
    const wanted = Number(l.amount) < 0 ? "expense" : "revenue";
    if (acct.type === wanted) out[l.id] = acct.id;
  }
  return out;
}
