/**
 * Background actions for the AI chat: the same writes the forms make (same RPCs, same
 * checks), run on the server instead of by driving the UI. Each one is two steps:
 *
 *   describe() — validates the arguments and builds the approval card (real account and
 *                contact names, formatted amounts). Called by /api/agent/step; an error goes
 *                straight back to the model so it can fix its call without bothering the user.
 *   execute()  — runs only after the user approves, from /api/agent/action.
 *
 * The voice agent (mascot) never gets these — it does its work on screen through the UI tools.
 * Every query runs on the caller's session-bound client, so RLS applies as it does for the forms.
 */
import { postManualEntry } from "@vitacount/posting-engine";
import type { AgentContext } from "@/lib/agent/tools";
import type { FormField } from "@/lib/agent/dom";
import { friendlyDbError } from "@/lib/db-errors";
import { isISODate } from "@/lib/dates";
import { percentTextToFraction } from "@/lib/money";
import { PAYMENT_METHODS } from "@/lib/documents";
import { addBankLine } from "@/lib/bank-feed";
import { getCurrentUser } from "@/lib/supabase/server";

export type ActionPreview = { summary: string; fields: FormField[] };
export type ActionResult = { ok: boolean; message: string; href?: string };

export interface ActionTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  describe: (ctx: AgentContext, args: Record<string, unknown>) => Promise<ActionPreview | { error: string }>;
  execute: (ctx: AgentContext, args: Record<string, unknown>) => Promise<ActionResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTACT_TYPES = ["customer", "vendor", "both"];

const str = (v: unknown) => String(v ?? "").trim();
const money = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const round2 = (n: number) => Math.round(n * 100) / 100;

function amount(v: unknown): number | null {
  const n = Number(String(v ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? round2(n) : null;
}

async function account(ctx: AgentContext, id: string, types?: string[]) {
  if (!UUID.test(id)) return null;
  const { data } = await ctx.supabase.from("accounts").select("id, code, name, type").eq("tenant_id", ctx.tenantId).eq("id", id).maybeSingle();
  if (!data || (types && !types.includes(data.type))) return null;
  return data as { id: string; code: string; name: string; type: string };
}

async function contact(ctx: AgentContext, id: string, role: "customer" | "vendor") {
  if (!UUID.test(id)) return null;
  const { data } = await ctx.supabase.from("contacts").select("id, display_name, type").eq("tenant_id", ctx.tenantId).eq("id", id).maybeSingle();
  if (!data || (data.type !== role && data.type !== "both")) return null;
  return data as { id: string; display_name: string; type: string };
}

const accountLabel = (a: { code: string; name: string }) => `${a.code} — ${a.name}`;

type SalesLine = { description: string; quantity: number; unitPrice: number; taxRate: number };
function salesLines(raw: unknown): SalesLine[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "Add at least one line (description, quantity, unitPrice).";
  const out: SalesLine[] = [];
  for (const [i, l] of raw.entries()) {
    const r = (l ?? {}) as Record<string, unknown>;
    const description = str(r.description);
    const quantity = Number(r.quantity ?? 1);
    const unitPrice = Number(r.unitPrice);
    // The model gives tax as a percent, like the invoice form (8.875 = 8.875%). It's converted to the
    // stored fraction by the same exact helper the form uses, so there is one conversion path and a
    // "0.5" can no longer mean 50% (remediation D-02).
    const fraction = percentTextToFraction(String(r.taxPercent ?? 0));
    if (fraction === null) return `Line ${i + 1}: taxPercent must be a percent from 0 to 100, e.g. 8.875 for 8.875%.`;
    const taxRate = Number(fraction);
    if (!description) return `Line ${i + 1} needs a description.`;
    if (!(quantity > 0)) return `Line ${i + 1} needs a quantity above zero.`;
    if (!Number.isFinite(unitPrice) || unitPrice < 0) return `Line ${i + 1} needs a price.`;
    out.push({ description, quantity, unitPrice: round2(unitPrice), taxRate });
  }
  return out;
}

const lineTotal = (lines: { quantity: number; unitPrice: number; taxRate: number }[]) =>
  round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice * (1 + l.taxRate), 0));

export const actionTools: ActionTool[] = [
  {
    name: "record_expense",
    description:
      "Record something already paid for (posted straight to the ledger: Dr expense / Cr cash). " +
      "Get the expense category's id from list_accounts (type expense) and the vendor's id from list_contacts if one is named.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD the expense was paid" },
        amount: { type: "number" },
        accountId: { type: "string", description: "expense account id (category)" },
        paymentMethod: { type: "string", enum: PAYMENT_METHODS.map((m) => m.value) },
        vendorId: { type: "string", description: "optional vendor contact id" },
        memo: { type: "string" },
      },
      required: ["date", "amount", "accountId", "paymentMethod"],
    },
    async describe(ctx, a) {
      const value = amount(a.amount);
      if (!isISODate(str(a.date))) return { error: "date must be YYYY-MM-DD." };
      if (value === null) return { error: "amount must be a number above zero." };
      if (!PAYMENT_METHODS.some((m) => m.value === str(a.paymentMethod))) return { error: "paymentMethod is not one of the allowed values." };
      const acct = await account(ctx, str(a.accountId), ["expense"]);
      if (!acct) return { error: "accountId isn't an expense account in this workspace — look it up with list_accounts." };
      const vendor = str(a.vendorId) ? await contact(ctx, str(a.vendorId), "vendor") : null;
      if (str(a.vendorId) && !vendor) return { error: "vendorId isn't a supplier in this workspace — look it up with list_contacts." };
      const method = PAYMENT_METHODS.find((m) => m.value === str(a.paymentMethod))!.label;
      return {
        summary: `Record a ${money(value)} ${acct.name.toLowerCase()} expense${vendor ? ` from ${vendor.display_name}` : ""} paid by ${method.toLowerCase()} on ${str(a.date)}.`,
        fields: [
          { label: "Amount", value: money(value) },
          { label: "Category", value: accountLabel(acct) },
          { label: "Paid by", value: method },
          { label: "Date", value: str(a.date) },
          ...(vendor ? [{ label: "Supplier", value: vendor.display_name }] : []),
          ...(str(a.memo) ? [{ label: "Memo", value: str(a.memo) }] : []),
        ],
      };
    },
    async execute(ctx, a) {
      const { error } = await ctx.supabase.rpc("post_expense_created", {
        p_tenant_id: ctx.tenantId,
        p_contact_id: str(a.vendorId) || null,
        p_expense_date: str(a.date),
        p_amount: amount(a.amount),
        p_account_id: str(a.accountId),
        p_payment_method: str(a.paymentMethod),
        p_memo: str(a.memo) || null,
      });
      if (error) return { ok: false, message: friendlyDbError(error) };
      return { ok: true, message: `Expense of ${money(amount(a.amount)!)} recorded.`, href: "/expenses" };
    },
  },
  {
    name: "create_invoice",
    description:
      "Create a draft invoice for a customer (get the customer's id from list_contacts). Lines: description, quantity, unitPrice, optional taxPercent as a percent (8.875 = 8.875%).",
    parameters: {
      type: "object",
      properties: {
        customerId: { type: "string" },
        issueDate: { type: "string", description: "YYYY-MM-DD" },
        dueDate: { type: "string", description: "optional YYYY-MM-DD" },
        lines: {
          type: "array",
          items: {
            type: "object",
            properties: {
              description: { type: "string" },
              quantity: { type: "number" },
              unitPrice: { type: "number" },
              taxPercent: { type: "number", description: "Sales tax as a percent: 8.875 means 8.875%. Omit for no tax." },
            },
            required: ["description", "quantity", "unitPrice"],
          },
        },
      },
      required: ["customerId", "issueDate", "lines"],
    },
    async describe(ctx, a) {
      if (!isISODate(str(a.issueDate))) return { error: "issueDate must be YYYY-MM-DD." };
      if (str(a.dueDate) && (!isISODate(str(a.dueDate)) || str(a.dueDate) < str(a.issueDate))) return { error: "dueDate must be YYYY-MM-DD, on or after issueDate." };
      const lines = salesLines(a.lines);
      if (typeof lines === "string") return { error: lines };
      const customer = await contact(ctx, str(a.customerId), "customer");
      if (!customer) return { error: "customerId isn't a customer in this workspace — look it up with list_contacts." };
      const total = lineTotal(lines);
      return {
        summary: `Create a ${money(total)} draft invoice for ${customer.display_name} dated ${str(a.issueDate)}.`,
        fields: [
          { label: "Customer", value: customer.display_name },
          ...lines.map((l, i) => ({ label: `Line ${i + 1}`, value: `${l.description} · ${l.quantity} × ${money(l.unitPrice)}${l.taxRate ? ` + ${round2(l.taxRate * 100)}% tax` : ""}` })),
          { label: "Total", value: money(total) },
          { label: "Issue date", value: str(a.issueDate) },
          ...(str(a.dueDate) ? [{ label: "Due", value: str(a.dueDate) }] : []),
        ],
      };
    },
    async execute(ctx, a) {
      const lines = salesLines(a.lines) as SalesLine[];
      const { data: id, error } = await ctx.supabase.rpc("create_sales_document", {
        p_tenant_id: ctx.tenantId,
        p_contact_id: str(a.customerId),
        p_document_type: "invoice",
        p_issue_date: str(a.issueDate),
        p_due_date: str(a.dueDate) || null,
        p_payment_method: null,
        p_payment_reference: null,
        p_lines: lines,
      });
      if (error) return { ok: false, message: friendlyDbError(error) };
      return { ok: true, message: `Draft invoice created for ${money(lineTotal(lines))}.`, href: `/sales/${id}` };
    },
  },
  {
    name: "create_bill",
    description:
      "Enter a supplier bill to pay later (get the vendor's id from list_contacts and each line's expense account id from list_accounts).",
    parameters: {
      type: "object",
      properties: {
        vendorId: { type: "string" },
        issueDate: { type: "string", description: "YYYY-MM-DD" },
        dueDate: { type: "string", description: "optional YYYY-MM-DD" },
        billNumber: { type: "string" },
        lines: {
          type: "array",
          items: {
            type: "object",
            properties: {
              accountId: { type: "string" },
              description: { type: "string" },
              quantity: { type: "number" },
              unitCost: { type: "number" },
            },
            required: ["accountId", "quantity", "unitCost"],
          },
        },
      },
      required: ["vendorId", "issueDate", "lines"],
    },
    async describe(ctx, a) {
      if (!isISODate(str(a.issueDate))) return { error: "issueDate must be YYYY-MM-DD." };
      if (str(a.dueDate) && !isISODate(str(a.dueDate))) return { error: "dueDate must be YYYY-MM-DD." };
      const vendor = await contact(ctx, str(a.vendorId), "vendor");
      if (!vendor) return { error: "vendorId isn't a supplier in this workspace — look it up with list_contacts." };
      if (!Array.isArray(a.lines) || a.lines.length === 0) return { error: "Add at least one line (accountId, quantity, unitCost)." };
      const fields: FormField[] = [{ label: "Supplier", value: vendor.display_name }];
      let total = 0;
      for (const [i, l] of (a.lines as Record<string, unknown>[]).entries()) {
        const acct = await account(ctx, str(l?.accountId));
        const qty = Number(l?.quantity ?? 1);
        const cost = Number(l?.unitCost);
        if (!acct) return { error: `Line ${i + 1}: accountId isn't an account in this workspace.` };
        if (!(qty > 0) || !(cost >= 0)) return { error: `Line ${i + 1} needs a quantity above zero and a cost.` };
        total += qty * cost;
        fields.push({ label: `Line ${i + 1}`, value: `${str(l.description) || acct.name} · ${qty} × ${money(cost)}` });
      }
      fields.push({ label: "Total", value: money(round2(total)) }, { label: "Bill date", value: str(a.issueDate) });
      if (str(a.dueDate)) fields.push({ label: "Due", value: str(a.dueDate) });
      return { summary: `Enter a ${money(round2(total))} bill from ${vendor.display_name} dated ${str(a.issueDate)}.`, fields };
    },
    async execute(ctx, a) {
      const lines = (a.lines as Record<string, unknown>[]).map((l) => {
        const quantity = Number(l.quantity ?? 1);
        const unitCost = round2(Number(l.unitCost));
        return { accountId: str(l.accountId), description: str(l.description) || null, quantity, unitCost, amount: round2(quantity * unitCost) };
      });
      const { data: id, error } = await ctx.supabase.rpc("create_bill_received", {
        p_tenant_id: ctx.tenantId,
        p_vendor_id: str(a.vendorId),
        p_bill_number: str(a.billNumber) || null,
        p_issue_date: str(a.issueDate),
        p_due_date: str(a.dueDate) || null,
        p_lines: lines,
      });
      if (error) return { ok: false, message: friendlyDbError(error) };
      return { ok: true, message: `Bill entered for ${money(round2(lines.reduce((s, l) => s + l.amount, 0)))}.`, href: `/expenses/${id}` };
    },
  },
  {
    name: "create_contact",
    description: "Add a customer, supplier (vendor) or both.",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", enum: CONTACT_TYPES },
        displayName: { type: "string" },
        email: { type: "string" },
        phone: { type: "string" },
      },
      required: ["type", "displayName"],
    },
    async describe(_ctx, a) {
      if (!CONTACT_TYPES.includes(str(a.type))) return { error: "type must be customer, vendor or both." };
      if (!str(a.displayName) || str(a.displayName).length > 200) return { error: "displayName is required (under 200 characters)." };
      if (str(a.email) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(a.email))) return { error: "email isn't a valid address." };
      const kind = str(a.type) === "vendor" ? "supplier" : str(a.type) === "both" ? "customer and supplier" : "customer";
      return {
        summary: `Add ${str(a.displayName)} as a ${kind}.`,
        fields: [
          { label: "Name", value: str(a.displayName) },
          { label: "Type", value: kind },
          ...(str(a.email) ? [{ label: "Email", value: str(a.email).toLowerCase() }] : []),
          ...(str(a.phone) ? [{ label: "Phone", value: str(a.phone) }] : []),
        ],
      };
    },
    async execute(ctx, a) {
      const { data, error } = await ctx.supabase
        .from("contacts")
        .insert({
          tenant_id: ctx.tenantId,
          type: str(a.type),
          display_name: str(a.displayName),
          email: str(a.email).toLowerCase() || null,
          phone: str(a.phone) || null,
          payment_terms: "net_30",
        })
        .select("id")
        .single();
      if (error) return { ok: false, message: friendlyDbError(error) };
      return { ok: true, message: `${str(a.displayName)} added (id ${data.id}).`, href: `/contacts?added=${data.id}` };
    },
  },
  {
    name: "add_bank_transaction",
    description:
      "Add an unmatched bank feed line (from list_bank_transactions with status unmatched) to the books under a category: " +
      "money out → an expense account, money in → a revenue account (ids from list_accounts). It then shows on Expenses, Overview and Reports.",
    parameters: {
      type: "object",
      properties: {
        bankTransactionId: { type: "string" },
        accountId: { type: "string", description: "expense account for money out, revenue account for money in" },
      },
      required: ["bankTransactionId", "accountId"],
    },
    async describe(ctx, a) {
      if (!UUID.test(str(a.bankTransactionId))) return { error: "bankTransactionId must be an id from list_bank_transactions." };
      const { data: tx } = await ctx.supabase
        .from("bank_transactions")
        .select("id, amount, posted_date, description, status")
        .eq("tenant_id", ctx.tenantId)
        .eq("id", str(a.bankTransactionId))
        .maybeSingle();
      if (!tx) return { error: "No such bank transaction in this workspace." };
      if (tx.status !== "unmatched") return { error: "That bank line is already in the books (or excluded)." };
      const moneyIn = Number(tx.amount) > 0;
      const acct = await account(ctx, str(a.accountId), moneyIn ? ["revenue", "equity", "liability"] : ["expense"]);
      if (!acct) return { error: moneyIn ? "Money in needs a revenue account id." : "Money out needs an expense account id." };
      return {
        summary: `Add “${tx.description}” (${moneyIn ? "+" : "−"}${money(Math.abs(Number(tx.amount)))}) to your books as ${acct.name}.`,
        fields: [
          { label: "Bank line", value: tx.description },
          { label: "Date", value: tx.posted_date },
          { label: "Amount", value: `${moneyIn ? "+" : "−"}${money(Math.abs(Number(tx.amount)))}` },
          { label: moneyIn ? "Income account" : "Category", value: accountLabel(acct) },
        ],
      };
    },
    async execute(ctx, a) {
      const user = await getCurrentUser();
      if (!user) return { ok: false, message: "Your session has ended." };
      const { error } = await addBankLine(ctx.supabase, ctx.tenantId, user.id, str(a.bankTransactionId), { kind: "category", accountId: str(a.accountId) });
      if (error) return { ok: false, message: error };
      return { ok: true, message: "Bank transaction added to the books.", href: "/banking" };
    },
  },
  {
    name: "create_journal_entry",
    description: "Post a manual journal entry. Debits must equal credits; account ids come from list_accounts.",
    parameters: {
      type: "object",
      properties: {
        entryDate: { type: "string", description: "YYYY-MM-DD" },
        memo: { type: "string" },
        lines: {
          type: "array",
          items: {
            type: "object",
            properties: { accountId: { type: "string" }, debit: { type: "number" }, credit: { type: "number" }, memo: { type: "string" } },
            required: ["accountId"],
          },
        },
      },
      required: ["entryDate", "lines"],
    },
    async describe(ctx, a) {
      if (!isISODate(str(a.entryDate))) return { error: "entryDate must be YYYY-MM-DD." };
      if (!Array.isArray(a.lines) || a.lines.length < 2) return { error: "A journal entry needs at least two lines." };
      const fields: FormField[] = [];
      for (const [i, l] of (a.lines as Record<string, unknown>[]).entries()) {
        const acct = await account(ctx, str(l?.accountId));
        if (!acct) return { error: `Line ${i + 1}: accountId isn't an account in this workspace.` };
        const dr = Number(l.debit) || 0;
        const cr = Number(l.credit) || 0;
        fields.push({ label: accountLabel(acct), value: dr ? `Dr ${money(dr)}` : `Cr ${money(cr)}` });
      }
      try {
        postManualEntry({ tenantId: ctx.tenantId, entryDate: str(a.entryDate), memo: str(a.memo), sourceType: "manual", lines: journalLines(a) });
      } catch (err) {
        return { error: err instanceof Error ? err.message : "The entry doesn't balance." };
      }
      const total = round2(journalLines(a).reduce((s, l) => s + l.debit, 0));
      fields.push({ label: "Date", value: str(a.entryDate) });
      if (str(a.memo)) fields.push({ label: "Memo", value: str(a.memo) });
      return { summary: `Post a ${money(total)} journal entry on ${str(a.entryDate)}${str(a.memo) ? ` — ${str(a.memo)}` : ""}.`, fields };
    },
    async execute(ctx, a) {
      const validated = postManualEntry({ tenantId: ctx.tenantId, entryDate: str(a.entryDate), memo: str(a.memo), sourceType: "manual", lines: journalLines(a) });
      const { error } = await ctx.supabase.rpc("post_manual_journal_entry", {
        p_tenant_id: ctx.tenantId,
        p_entry_date: validated.entryDate,
        p_memo: validated.memo ?? null,
        p_lines: validated.lines.map((l) => ({ accountId: l.accountId, debit: l.debit ?? 0, credit: l.credit ?? 0, memo: l.memo ?? null })),
      });
      if (error) return { ok: false, message: friendlyDbError(error) };
      return { ok: true, message: "Journal entry posted.", href: "/cpa/journal-entries" };
    },
  },
];

function journalLines(a: Record<string, unknown>) {
  return (a.lines as Record<string, unknown>[]).map((l) => ({
    accountId: str(l.accountId),
    debit: Number(l.debit) || 0,
    credit: Number(l.credit) || 0,
    memo: str(l.memo) || undefined,
  }));
}

export function actionToolSchemas() {
  return actionTools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

export function getActionTool(name: string): ActionTool | undefined {
  return actionTools.find((t) => t.name === name);
}
