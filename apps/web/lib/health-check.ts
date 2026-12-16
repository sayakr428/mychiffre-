import "server-only";
import type { createClient } from "@/lib/supabase/server";
import { todayISO } from "@/lib/dates";
import { resolveDashboardRange } from "@/lib/date-range";
import { getDashboardFinancials } from "@/lib/dashboard-queries";
import { getBalanceSheetReport, getProfitAndLossReport } from "@/lib/reports-queries";

/**
 * Books health check: recomputes the numbers the app shows from the raw records and checks
 * that they agree with each other — ledger vs sub-ledgers (AR, AP, bank), documents vs their
 * payments, and the Overview vs the Reports. Read-only; runs under the user's own session (RLS).
 */

type Supabase = Awaited<ReturnType<typeof createClient>>;
export type CheckStatus = "pass" | "warn" | "fail";
export type HealthCheck = { id: string; area: string; title: string; status: CheckStatus; detail: string; items?: string[] };
export type HealthReport = { generatedAt: string; tenantId: string; summary: Record<CheckStatus, number>; figures: Record<string, number>; checks: HealthCheck[] };

const CENT = 0.005;
const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => `${n < 0 ? "−" : ""}$${Math.abs(r2(n)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const same = (a: number, b: number) => Math.abs(a - b) < CENT;

/** Every row of a tenant-scoped query, paged past PostgREST's 1000-row cap. */
async function all<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < 1000) return out;
  }
}

type Line = { journal_entry_id: string; account_id: string; debit: number; credit: number; je: { entry_date: string; source_type: string; source_id: string | null; memo: string | null } };

export async function runBooksHealthCheck(supabase: Supabase, tenantId: string): Promise<HealthReport> {
  const today = todayISO();
  const checks: HealthCheck[] = [];
  const add = (c: HealthCheck) => checks.push(c);

  const [accounts, lines, invoices, bills, payIn, payOut, payApps, billApps, expenses, bankAccounts, bankLines, matches] = await Promise.all([
    all((a, b) => supabase.from("accounts").select("id, code, name, type").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) =>
      supabase
        .from("journal_entry_lines")
        .select("journal_entry_id, account_id, debit, credit, je:journal_entries!inner(entry_date, source_type, source_id, memo, tenant_id, status)")
        .eq("je.tenant_id", tenantId)
        .eq("je.status", "posted")
        .order("id")
        .range(a, b),
    ) as Promise<Line[]>,
    all((a, b) => supabase.from("invoices").select("id, invoice_number, document_type, status, total, balance_due").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("bills").select("id, bill_number, document_type, status, total, balance_due").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("payments_received").select("id, amount, unapplied_amount").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("payments_made").select("id, amount").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("payment_applications").select("invoice_id, amount_applied, payment:payments_received!inner(tenant_id)").eq("payment.tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("bill_payment_applications").select("bill_id, amount_applied, payment:payments_made!inner(tenant_id)").eq("payment.tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("expenses").select("id, amount, status, expense_date").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("bank_accounts").select("id, name, current_balance").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("bank_transactions").select("id, bank_account_id, amount, status, description").eq("tenant_id", tenantId).range(a, b)),
    all((a, b) => supabase.from("reconciliation_matches").select("id, bank_transaction_id, matched_type, matched_id, status").eq("tenant_id", tenantId).range(a, b)),
  ]);

  const acct = new Map(accounts.map((a) => [a.id, a]));
  const byCode = (code: string) => accounts.find((a) => a.code === code);
  const balanceOf = (accountId: string | undefined, sign: 1 | -1) =>
    accountId ? r2(lines.filter((l) => l.account_id === accountId).reduce((s, l) => s + sign * (Number(l.debit) - Number(l.credit)), 0)) : 0;

  // ── Ledger integrity ────────────────────────────────────────────────────
  const entries = new Map<string, { dr: number; cr: number; memo: string | null; date: string }>();
  let totalDr = 0;
  let totalCr = 0;
  const orphanLines: string[] = [];
  for (const l of lines) {
    const e = entries.get(l.journal_entry_id) ?? { dr: 0, cr: 0, memo: l.je.memo, date: l.je.entry_date };
    e.dr += Number(l.debit);
    e.cr += Number(l.credit);
    entries.set(l.journal_entry_id, e);
    totalDr += Number(l.debit);
    totalCr += Number(l.credit);
    if (!acct.has(l.account_id)) orphanLines.push(`Entry ${l.journal_entry_id.slice(0, 8)} uses an account outside this workspace`);
  }
  const unbalanced = [...entries.entries()].filter(([, e]) => !same(e.dr, e.cr));
  add({
    id: "ledger-entries-balance",
    area: "Ledger",
    title: "Every journal entry balances (debits = credits)",
    status: unbalanced.length ? "fail" : "pass",
    detail: unbalanced.length ? `${unbalanced.length} of ${entries.size} entries don't balance.` : `All ${entries.size} posted entries balance.`,
    items: unbalanced.slice(0, 20).map(([id, e]) => `${e.date} ${e.memo ?? id.slice(0, 8)}: Dr ${money(e.dr)} / Cr ${money(e.cr)}`),
  });
  add({
    id: "trial-balance",
    area: "Ledger",
    title: "Trial balance is even",
    status: same(totalDr, totalCr) ? "pass" : "fail",
    detail: `Total debits ${money(totalDr)} · total credits ${money(totalCr)}.`,
  });
  add({
    id: "ledger-accounts",
    area: "Ledger",
    title: "Every ledger line uses one of this workspace's accounts",
    status: orphanLines.length ? "fail" : "pass",
    detail: orphanLines.length ? `${orphanLines.length} lines point at unknown accounts.` : "All lines map to this workspace's chart of accounts.",
    items: orphanLines.slice(0, 20),
  });

  // ── Balance sheet ───────────────────────────────────────────────────────
  const bs = await getBalanceSheetReport(tenantId);
  const bsGap = r2(bs.totalAssets - (bs.totalLiabilities + bs.totalEquity));
  add({
    id: "balance-sheet",
    area: "Reports",
    title: "Balance sheet balances (assets = liabilities + equity)",
    status: same(bsGap, 0) ? "pass" : "fail",
    detail: `Assets ${money(bs.totalAssets)} · liabilities ${money(bs.totalLiabilities)} · equity incl. earnings ${money(bs.totalEquity)}${same(bsGap, 0) ? "." : ` — off by ${money(bsGap)}.`}`,
  });

  // ── Overview vs Reports ─────────────────────────────────────────────────
  const range = resolveDashboardRange({ range: "this_month" });
  const [fin, pnl] = await Promise.all([getDashboardFinancials(tenantId, range), getProfitAndLossReport(tenantId, range.from, range.dataTo)]);
  const overviewOk = same(fin.kpis.totalIncome, pnl.totalRevenue) && same(fin.kpis.totalExpenses, pnl.totalExpenses);
  add({
    id: "overview-vs-pnl",
    area: "Overview",
    title: "Overview income & expenses match the P&L report (this month)",
    status: overviewOk ? "pass" : "fail",
    detail: `Overview: income ${money(fin.kpis.totalIncome)}, expenses ${money(fin.kpis.totalExpenses)} · P&L: revenue ${money(pnl.totalRevenue)}, expenses ${money(pnl.totalExpenses)}.`,
  });
  const seriesIncome = fin.series.reduce((s, p) => s + (p.income ?? 0), 0);
  const seriesExpenses = fin.series.reduce((s, p) => s + (p.expenses ?? 0), 0);
  add({
    id: "overview-chart",
    area: "Overview",
    title: "Overview chart adds up to the Overview totals",
    status: same(seriesIncome, fin.kpis.totalIncome) && same(seriesExpenses, fin.kpis.totalExpenses) ? "pass" : "fail",
    detail: `Chart: income ${money(seriesIncome)}, expenses ${money(seriesExpenses)} · totals: ${money(fin.kpis.totalIncome)}, ${money(fin.kpis.totalExpenses)}.`,
  });

  // ── Bank vs books ───────────────────────────────────────────────────────
  const cash = byCode("1000");
  const ledgerCash = balanceOf(cash?.id, 1);
  const bankTotal = r2(bankAccounts.reduce((s, b) => s + Number(b.current_balance || 0), 0));
  const unreviewed = bankLines.filter((t) => t.status === "unmatched");
  const unreviewedNet = r2(unreviewed.reduce((s, t) => s + Number(t.amount), 0));
  const openingMemos = new Set(lines.filter((l) => l.je.memo?.startsWith("Opening balance · ")).map((l) => l.je.memo));
  const missingOpening = bankAccounts.filter((b) => !openingMemos.has(`Opening balance · ${b.name}`));
  const expectedCash = r2(bankTotal - unreviewedNet);
  const cashGap = r2(ledgerCash - expectedCash);
  add({
    id: "bank-vs-books",
    area: "Banking",
    title: "Cash in the books agrees with the connected bank accounts",
    status: bankAccounts.length === 0 ? "warn" : same(cashGap, 0) ? "pass" : "warn",
    detail:
      bankAccounts.length === 0
        ? "No bank accounts connected, so there's nothing to reconcile Cash against."
        : `Bank balance ${money(bankTotal)} − not-yet-added lines ${money(unreviewedNet)} = ${money(expectedCash)} expected · books (1000 Cash) ${money(ledgerCash)}` +
          (same(cashGap, 0) ? " — they agree." : ` — difference ${money(cashGap)}. Usually cash/card spending recorded by hand that never came through the feed, or an opening balance not yet added.`),
    items: [
      ...missingOpening.map((b) => `Opening balance not in the books yet: ${b.name}`),
      ...unreviewed.slice(0, 10).map((t) => `Waiting for review: ${t.description} (${money(Number(t.amount))})`),
    ],
  });
  add({
    id: "bank-opening",
    area: "Banking",
    title: "Every bank account's opening balance is in the books",
    status: missingOpening.length ? "warn" : "pass",
    detail: missingOpening.length ? `${missingOpening.length} of ${bankAccounts.length} accounts still need “Add opening balance” on the Banking page.` : `All ${bankAccounts.length} accounts are in the books.`,
    items: missingOpening.map((b) => b.name),
  });

  // Matched lines must point at an approved match whose record exists.
  const invoiceIds = new Set(invoices.map((i) => i.id));
  const billIds = new Set(bills.map((b) => b.id));
  const expenseIds = new Set(expenses.map((e) => e.id));
  const entryIds = new Set(entries.keys());
  const recordExists = (type: string, id: string | null) =>
    !!id && (type === "invoice_payment" ? invoiceIds.has(id) : type === "bill_payment" ? billIds.has(id) : type === "expense" ? expenseIds.has(id) : type === "journal_entry" ? entryIds.has(id) : true);
  const feedProblems: string[] = [];
  for (const t of bankLines.filter((x) => x.status === "matched")) {
    const approved = matches.filter((m) => m.bank_transaction_id === t.id && m.status === "approved");
    if (approved.length === 0) feedProblems.push(`“${t.description}” is marked added but has no approved match`);
    else if (approved.length > 1) feedProblems.push(`“${t.description}” has ${approved.length} approved matches (counted twice?)`);
    else if (!recordExists(approved[0].matched_type, approved[0].matched_id)) feedProblems.push(`“${t.description}” points at a ${approved[0].matched_type.replace("_", " ")} that no longer exists`);
  }
  for (const m of matches.filter((x) => x.status === "approved")) {
    const t = bankLines.find((x) => x.id === m.bank_transaction_id);
    if (t && t.status === "unmatched") feedProblems.push(`“${t.description}” has an approved match but is still waiting for review`);
  }
  add({
    id: "bank-feed-links",
    area: "Banking",
    title: "Every added bank line is linked to exactly one record",
    status: feedProblems.length ? "fail" : "pass",
    detail: feedProblems.length ? `${feedProblems.length} problems in the bank feed.` : `${bankLines.filter((t) => t.status === "matched").length} added, ${unreviewed.length} waiting, ${bankLines.filter((t) => t.status === "excluded").length} excluded — all consistent.`,
    items: feedProblems.slice(0, 20),
  });

  // ── Receivables ─────────────────────────────────────────────────────────
  const appliedTo = new Map<string, number>();
  for (const a of payApps) appliedTo.set(a.invoice_id, (appliedTo.get(a.invoice_id) ?? 0) + Number(a.amount_applied));
  const invoiceProblems: string[] = [];
  for (const inv of invoices.filter((i) => i.document_type === "invoice" || i.document_type === "debit_note")) {
    const due = Number(inv.balance_due || 0);
    const open = ["sent", "partial", "overdue"].includes(inv.status);
    if (due < -CENT) invoiceProblems.push(`${inv.invoice_number}: negative balance ${money(due)}`);
    if (inv.status === "paid" && due > CENT) invoiceProblems.push(`${inv.invoice_number}: marked paid but ${money(due)} still due`);
    if (open && due < CENT) invoiceProblems.push(`${inv.invoice_number}: status “${inv.status}” but nothing is due`);
    if (inv.status !== "draft" && inv.status !== "void") {
      const expected = r2(Number(inv.total) - (appliedTo.get(inv.id) ?? 0));
      if (due > expected + CENT) invoiceProblems.push(`${inv.invoice_number}: balance ${money(due)} is more than total − payments (${money(expected)})`);
    }
  }
  add({
    id: "invoice-balances",
    area: "Sales",
    title: "Invoice balances and statuses agree with their payments",
    status: invoiceProblems.length ? "fail" : "pass",
    detail: invoiceProblems.length ? `${invoiceProblems.length} invoices look wrong.` : `${invoices.length} sales documents checked.`,
    items: invoiceProblems.slice(0, 20),
  });
  const openAR = r2(invoices.filter((i) => ["invoice", "debit_note"].includes(i.document_type) && ["sent", "partial", "overdue"].includes(i.status)).reduce((s, i) => s + Number(i.balance_due || 0), 0));
  const customerCredit = r2(payIn.reduce((s, p) => s + Number(p.unapplied_amount || 0), 0));
  const arAccount = byCode("1010");
  const ledgerAR = balanceOf(arAccount?.id, 1);
  // Journal entries typed in by hand straight to AR have no invoice behind them — call them out
  // separately, so a deliberate adjustment reads as such rather than as broken numbers.
  const manualAR = r2(lines.filter((l) => l.account_id === arAccount?.id && l.je.source_type === "manual").reduce((s, l) => s + Number(l.debit) - Number(l.credit), 0));
  const arExpected = r2(openAR - customerCredit);
  const arTies = same(ledgerAR, arExpected);
  const arTiesWithoutManual = !arTies && !same(manualAR, 0) && same(ledgerAR - manualAR, arExpected);
  add({
    id: "ar-tie-out",
    area: "Sales",
    title: "Accounts receivable in the ledger = open invoices − customer credit",
    status: arTies ? "pass" : arTiesWithoutManual ? "warn" : "fail",
    detail:
      `Ledger AR (1010) ${money(ledgerAR)} · open invoices ${money(openAR)} − unapplied customer credit ${money(customerCredit)} = ${money(arExpected)}.` +
      (arTiesWithoutManual ? ` The ${money(manualAR)} difference is manual journal entries posted straight to AR, not linked to any invoice.` : ""),
    items: arTies
      ? []
      : [...new Set(lines.filter((l) => l.account_id === arAccount?.id && l.je.source_type === "manual").map((l) => `${l.je.entry_date} ${l.je.memo ?? "manual entry"}`))],
  });

  // ── Payables ────────────────────────────────────────────────────────────
  const paidBills = new Map<string, number>();
  for (const a of billApps) paidBills.set(a.bill_id, (paidBills.get(a.bill_id) ?? 0) + Number(a.amount_applied));
  const billProblems: string[] = [];
  for (const b of bills.filter((x) => x.document_type === "bill")) {
    const due = Number(b.balance_due || 0);
    if (due < -CENT) billProblems.push(`${b.bill_number ?? b.id.slice(0, 8)}: negative balance ${money(due)}`);
    if (b.status === "paid" && due > CENT) billProblems.push(`${b.bill_number ?? b.id.slice(0, 8)}: marked paid but ${money(due)} still due`);
    if (["open", "partial", "scheduled"].includes(b.status) && due < CENT) billProblems.push(`${b.bill_number ?? b.id.slice(0, 8)}: status “${b.status}” but nothing is due`);
    if (due > r2(Number(b.total) - (paidBills.get(b.id) ?? 0)) + CENT) billProblems.push(`${b.bill_number ?? b.id.slice(0, 8)}: balance is more than total − payments`);
  }
  add({
    id: "bill-balances",
    area: "Expenses",
    title: "Bill balances and statuses agree with their payments",
    status: billProblems.length ? "fail" : "pass",
    detail: billProblems.length ? `${billProblems.length} bills look wrong.` : `${bills.length} purchase documents checked.`,
    items: billProblems.slice(0, 20),
  });
  const openAP = r2(bills.filter((b) => b.document_type === "bill" && ["open", "partial", "scheduled"].includes(b.status)).reduce((s, b) => s + Number(b.balance_due || 0), 0));
  const supplierCredit = r2(bills.filter((b) => b.document_type === "vendor_credit").reduce((s, b) => s + Number(b.balance_due || 0), 0));
  const ledgerAP = balanceOf(byCode("2000")?.id, -1);
  add({
    id: "ap-tie-out",
    area: "Expenses",
    title: "Accounts payable in the ledger = open bills − supplier credit",
    status: same(ledgerAP, openAP - supplierCredit) ? "pass" : "fail",
    detail: `Ledger AP (2000) ${money(ledgerAP)} · open bills ${money(openAP)} − unused supplier credit ${money(supplierCredit)} = ${money(openAP - supplierCredit)}.`,
  });

  // ── Every record is in the ledger ───────────────────────────────────────
  const sourced = (type: string) => new Set(lines.filter((l) => l.je.source_type === type && l.je.source_id).map((l) => l.je.source_id as string));
  const expenseEntries = sourced("expense");
  const unpostedExpenses = expenses.filter((e) => e.status === "posted" && !expenseEntries.has(e.id));
  add({
    id: "expenses-posted",
    area: "Expenses",
    title: "Every recorded expense is in the ledger",
    status: unpostedExpenses.length ? "fail" : "pass",
    detail: unpostedExpenses.length ? `${unpostedExpenses.length} posted expenses have no journal entry.` : `${expenses.length} expenses checked (${money(expenses.reduce((s, e) => s + Number(e.amount), 0))}).`,
    items: unpostedExpenses.slice(0, 20).map((e) => `${e.expense_date} ${money(Number(e.amount))}`),
  });
  const futureEntries = [...entries.values()].filter((e) => e.date > today);
  add({
    id: "future-dated",
    area: "Ledger",
    title: "No entries dated in the future",
    status: futureEntries.length ? "warn" : "pass",
    detail: futureEntries.length ? `${futureEntries.length} entries are dated after today — they won't show in this month's numbers until then.` : "Nothing is dated after today.",
    items: futureEntries.slice(0, 10).map((e) => `${e.date} ${e.memo ?? ""}`),
  });

  const summary = { pass: 0, warn: 0, fail: 0 } as Record<CheckStatus, number>;
  for (const c of checks) summary[c.status]++;
  return {
    generatedAt: new Date().toISOString(),
    tenantId,
    summary,
    figures: {
      ledgerCash,
      bankTotal,
      unreviewedBankNet: unreviewedNet,
      ledgerAR,
      openInvoices: openAR,
      ledgerAP,
      openBills: openAP,
      totalAssets: r2(bs.totalAssets),
      totalLiabilities: r2(bs.totalLiabilities),
      totalEquity: r2(bs.totalEquity),
      monthIncome: r2(fin.kpis.totalIncome),
      monthExpenses: r2(fin.kpis.totalExpenses),
      paymentsReceived: r2(payIn.reduce((s, p) => s + Number(p.amount), 0)),
      paymentsMade: r2(payOut.reduce((s, p) => s + Number(p.amount), 0)),
    },
    checks,
  };
}
