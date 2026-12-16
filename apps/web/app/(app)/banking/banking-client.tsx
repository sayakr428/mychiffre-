"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useTransition } from "react";
import { Building2, Plus, RefreshCw, ArrowUpRight, ArrowDownLeft, Sparkles, Check, Loader2, Link2, ChevronLeft, ChevronRight } from "lucide-react";
import { ConnectBankModal } from "@/components/connect-bank-modal";
import { BezelCard } from "@/components/bezel-card";
import {
  addBankLinesAction,
  postOpeningBalanceAction,
  suggestBankCategoriesAction,
  syncBankTransactionsAction,
  type BankLineInput,
} from "@/lib/actions/banking";

export type CategoryOption = { id: string; code: string; name: string; type: string };
export type SuggestedMatch = { matchId: string; label: string };

export type BankAccountRow = {
  id: string;
  name: string;
  institution_name: string | null;
  account_type: string | null;
  current_balance: number | string | null;
  last_synced_at: string | null;
  inBooks: boolean;
};
export type BankTransactionRow = { id: string; posted_date: string; amount: number | string; description: string; status: string };

interface BankingClientProps {
  bankAccounts: BankAccountRow[];
  bankTransactions: BankTransactionRow[];
  categories: CategoryOption[];
  suggestedMatches: Record<string, SuggestedMatch>;
  /** set on /banking/[id]: everything is scoped to this one account */
  account?: BankAccountRow;
}

const FLASH = ["ring-2", "ring-primary/60"];

/** Brings a section into view and flashes it, so a click on a summary card lands somewhere obvious. */
function jumpTo(id: string) {
  const el = document.getElementById(id);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "start" });
  el.classList.add(...FLASH);
  window.setTimeout(() => el.classList.toggle(FLASH[0], false) || el.classList.toggle(FLASH[1], false), 1600);
}

/** A summary card that does something when clicked. */
function StatCard({ label, value, hint, onClick }: { label: string; value: React.ReactNode; hint?: string; onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!onClick}
      className="group cursor-pointer rounded-xl border border-border bg-card p-5 text-left transition-colors duration-200 hover:border-primary/40 hover:bg-primary/[0.03] disabled:cursor-default disabled:hover:border-border disabled:hover:bg-card"
    >
      <div className="flex items-center justify-between text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
        {onClick && <ChevronRight className="h-4 w-4 opacity-0 transition-opacity group-hover:opacity-100" />}
      </div>
      <div className="mt-3 font-heading text-2xl font-semibold tabular-nums text-foreground">{value}</div>
      {hint && <div className="mt-1 text-[11px] text-muted-foreground">{hint}</div>}
    </button>
  );
}

const money = (n: number) => `$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** "match:<id>" | "acct:<id>" | "" — what a review row will do when added. */
function toInput(txId: string, value: string): BankLineInput | null {
  if (value.startsWith("match:")) return { txId, choice: { kind: "match", matchId: value.slice(6) } };
  if (value.startsWith("acct:")) return { txId, choice: { kind: "category", accountId: value.slice(5) } };
  return null;
}

export function BankingClient({ bankAccounts, bankTransactions, categories, suggestedMatches, account }: BankingClientProps) {
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [notice, setNotice] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [suggestions, setSuggestions] = useState<Record<string, string>>({});
  const [suggesting, setSuggesting] = useState(false);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [busyRows, setBusyRows] = useState<Set<string>>(new Set());
  const [isPending, startTransition] = useTransition();

  const toReview = bankTransactions.filter((tx) => tx.status === "unmatched");
  const reviewed = bankTransactions.filter((tx) => tx.status !== "unmatched");
  const needsSuggestion = toReview.some((tx) => !suggestedMatches[tx.id]);
  const added = reviewed.filter((t) => t.status === "matched");
  const moneyIn = added.filter((t) => Number(t.amount) > 0).reduce((sum, t) => sum + Number(t.amount), 0);
  const moneyOut = added.filter((t) => Number(t.amount) < 0).reduce((sum, t) => sum - Number(t.amount), 0);

  // Links like /banking#for-review land on (and flash) that section.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (id) window.setTimeout(() => jumpTo(id), 150);
  }, []);

  // Vita categorizes the review queue as soon as the page opens.
  useEffect(() => {
    if (!needsSuggestion) return;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- shows the "Vita is categorizing" state while the request runs.
    setSuggesting(true);
    suggestBankCategoriesAction()
      .then((s) => !cancelled && setSuggestions(s))
      .catch(() => {})
      .finally(() => !cancelled && setSuggesting(false));
    return () => {
      cancelled = true;
    };
  }, [needsSuggestion]);

  const byType = useMemo(() => {
    const group = (t: string) => categories.filter((c) => c.type === t);
    return { expense: group("expense"), revenue: group("revenue"), other: categories.filter((c) => c.type === "equity" || c.type === "liability") };
  }, [categories]);

  const valueFor = (txId: string) => {
    if (picked[txId] !== undefined) return picked[txId];
    if (suggestedMatches[txId]) return `match:${suggestedMatches[txId].matchId}`;
    if (suggestions[txId]) return `acct:${suggestions[txId]}`;
    return "";
  };
  const isVitaPick = (txId: string) => picked[txId] === undefined && (!!suggestedMatches[txId] || !!suggestions[txId]);
  const ready = toReview.map((tx) => toInput(tx.id, valueFor(tx.id))).filter((x): x is BankLineInput => x !== null);

  function add(items: BankLineInput[]) {
    if (items.length === 0) return;
    setNotice(null);
    setBusyRows(new Set(items.map((i) => i.txId)));
    startTransition(async () => {
      const res = await addBankLinesAction(items);
      setBusyRows(new Set());
      if (res.error) setNotice({ tone: "error", text: res.added > 0 ? `Added ${res.added}, then stopped: ${res.error}` : res.error });
      else setNotice({ tone: "info", text: `Added ${res.added} ${res.added === 1 ? "transaction" : "transactions"} to your books.` });
    });
  }

  async function handleSync() {
    setIsSyncing(true);
    setNotice(null);
    try {
      const res = await syncBankTransactionsAction();
      setNotice({ tone: "info", text: `Sync complete — ${res.matchesCreated} new suggested ${res.matchesCreated === 1 ? "match" : "matches"}.` });
    } catch (err) {
      setNotice({ tone: "error", text: err instanceof Error ? err.message : "Failed to sync" });
    } finally {
      setIsSyncing(false);
    }
  }

  function addOpening(accountId: string) {
    startTransition(async () => {
      const res = await postOpeningBalanceAction(accountId);
      setNotice(res.error ? { tone: "error", text: res.error } : { tone: "info", text: "Opening balance added to your books." });
    });
  }

  const totalBalance = bankAccounts.reduce((sum, acc) => sum + Number(acc.current_balance || 0), 0);
  const selectClass =
    "h-8 w-full min-w-0 rounded-lg border border-border bg-background px-2 text-xs text-foreground focus:border-primary focus:outline-hidden sm:w-64";

  return (
    <div className="mx-auto max-w-[1400px] space-y-6">
      {/* Action Bar */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        {account ? (
          <div>
            <Link href="/banking" className="mb-2 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
              <ChevronLeft className="h-3.5 w-3.5" /> All bank accounts
            </Link>
            <h1 className="flex items-center gap-2 font-heading text-2xl font-semibold tracking-tight text-foreground">
              <Building2 className="h-5 w-5 text-primary" />
              {account.name}
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              {account.institution_name} · {(account.account_type || "checking").replace(/_/g, " ")} · last synced {account.last_synced_at?.slice(0, 10) || "just now"}
            </p>
          </div>
        ) : (
          <div>
            <h1 className="font-heading text-2xl font-semibold tracking-tight text-foreground">Banking</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Bank feeds come in here. Add each line to your books and it shows up on Expenses, Overview and Reports.
            </p>
          </div>
        )}

        <div className="flex items-center gap-2">
          <button
            onClick={handleSync}
            disabled={isSyncing}
            className="flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-card px-4 py-2 text-xs font-medium text-foreground transition-colors duration-200 hover:bg-foreground/5 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isSyncing ? "animate-spin" : ""}`} />
            <span>{isSyncing ? "Running matcher…" : "Sync feeds & match"}</span>
          </button>
          <button
            onClick={() => setShowConnectModal(true)}
            className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground transition-colors duration-200 hover:bg-primary/90 active:scale-[0.98]"
          >
            <Plus className="h-4 w-4" />
            <span>Connect bank account</span>
          </button>
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className={`rounded-xl border p-3 text-xs ${notice.tone === "error" ? "border-destructive/30 bg-destructive/5 text-destructive" : "border-primary/20 bg-primary/5 text-primary"}`}
        >
          {notice.text}
        </div>
      )}

      {/* Summary cards — each one takes you to what it counts */}
      {account ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard label="Bank balance" value={money(Number(account.current_balance || 0))} hint={account.inBooks ? "Opening balance is in your books" : "Not in your books yet"} onClick={() => jumpTo("accounts")} />
          <StatCard label="Money in (added)" value={money(moneyIn)} hint={`${added.filter((t) => Number(t.amount) > 0).length} deposits in your books`} onClick={added.length ? () => jumpTo("in-books") : undefined} />
          <StatCard label="Money out (added)" value={money(moneyOut)} hint={`${added.filter((t) => Number(t.amount) < 0).length} payments in your books`} onClick={added.length ? () => jumpTo("in-books") : undefined} />
          <StatCard label="Waiting for review" value={toReview.length} hint={toReview.length ? "Review and add to your books" : "All caught up"} onClick={() => jumpTo("for-review")} />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <StatCard label="Total bank balance" value={`$${totalBalance.toLocaleString("en-US", { minimumFractionDigits: 2 })}`} hint="See each account" onClick={() => jumpTo("accounts")} />
          <StatCard label="Connected accounts" value={bankAccounts.length} hint="Open an account for its details" onClick={() => jumpTo("accounts")} />
          <StatCard label="Waiting for review" value={toReview.length} hint={toReview.length ? "Review and add to your books" : "All caught up"} onClick={() => jumpTo("for-review")} />
        </div>
      )}

      {/* Connected Bank Accounts List */}
      <div id="accounts" className="scroll-mt-20 space-y-3 rounded-2xl transition-shadow duration-300">
        <h2 className="font-heading text-sm font-semibold text-foreground">{account ? "Books status" : "Connected accounts"}</h2>
        {bankAccounts.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-card/30 p-8 text-center text-xs text-muted-foreground">
            No bank accounts connected yet. Click &quot;Connect bank account&quot; to add a Plaid sandbox feed.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {bankAccounts.map((acc) => (
              <BezelCard key={acc.id} className={account ? "" : "group relative hover:border-primary/40"}>
                {!account && (
                  // The whole card opens the account; the opening-balance button below sits above this link.
                  <Link href={`/banking/${acc.id}`} aria-label={`Open ${acc.name}`} className="absolute inset-0 rounded-xl" />
                )}
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Building2 className="h-4 w-4 text-primary" />
                    <span className="text-xs font-semibold text-foreground">{acc.name}</span>
                  </div>
                  <span className="rounded-full bg-positive/10 px-2 py-0.5 text-[10px] font-semibold text-positive capitalize">
                    {(acc.account_type || "checking").replace(/_/g, " ")}
                  </span>
                </div>
                <div className="mt-3 font-heading text-lg font-semibold tabular-nums text-foreground">
                  ${Number(acc.current_balance || 0).toLocaleString("en-US", { minimumFractionDigits: 2 })}
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>
                    {acc.institution_name} • Last synced {acc.last_synced_at?.slice(0, 10) || "Just now"}
                  </span>
                  {!account && (
                    <span className="flex items-center gap-0.5 font-medium text-primary opacity-0 transition-opacity group-hover:opacity-100">
                      Details <ChevronRight className="h-3.5 w-3.5" />
                    </span>
                  )}
                </div>
                <div className="relative z-10 mt-3 border-t border-border/60 pt-3">
                  {acc.inBooks ? (
                    <span className="flex items-center gap-1.5 text-[11px] font-medium text-positive">
                      <Check className="h-3.5 w-3.5" /> Opening balance is in your books
                    </span>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-warning">Not in your books yet</span>
                      <button
                        onClick={() => addOpening(acc.id)}
                        disabled={isPending}
                        className="cursor-pointer rounded-full bg-primary/10 px-3 py-1 text-[11px] font-semibold text-primary hover:bg-primary/15 disabled:opacity-50"
                      >
                        Add opening balance
                      </button>
                    </div>
                  )}
                </div>
              </BezelCard>
            ))}
          </div>
        )}
      </div>

      {/* For review */}
      <div id="for-review" className="scroll-mt-20 rounded-2xl bg-foreground/[0.03] p-1.5 ring-1 ring-foreground/[0.06] transition-shadow duration-300">
        <div className="overflow-hidden rounded-xl bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-6 py-4">
            <div>
              <h3 className="font-heading text-sm font-semibold text-foreground">For review</h3>
              <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                {suggesting ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" /> Vita is categorizing your transactions…
                  </>
                ) : (
                  "Check Vita's pick for each line, change it if needed, then add it to your books."
                )}
              </p>
            </div>
            {toReview.length > 0 && (
              <button
                onClick={() => add(ready)}
                disabled={isPending || ready.length === 0}
                className="flex cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-default disabled:opacity-40"
              >
                {isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
                Add all ({ready.length})
              </button>
            )}
          </div>
          {toReview.length === 0 ? (
            <div className="p-8 text-center text-xs text-muted-foreground">Nothing to review — every bank line is in your books.</div>
          ) : (
            <div className="divide-y divide-border/50 text-xs">
              {toReview.map((tx) => {
                const amount = Number(tx.amount);
                const isCredit = amount > 0;
                const match = suggestedMatches[tx.id];
                const value = valueFor(tx.id);
                const input = toInput(tx.id, value);
                const busy = busyRows.has(tx.id);
                const primary = isCredit ? byType.revenue : byType.expense;
                return (
                  <div key={tx.id} className="flex flex-col gap-3 px-6 py-3 transition-colors hover:bg-muted/20 lg:flex-row lg:items-center">
                    <div className="flex min-w-0 flex-1 items-center gap-3">
                      <div className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${isCredit ? "bg-positive/10 text-positive" : "bg-muted text-muted-foreground"}`}>
                        {isCredit ? <ArrowDownLeft className="h-4 w-4" /> : <ArrowUpRight className="h-4 w-4" />}
                      </div>
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{tx.description}</div>
                        <div className="text-[11px] text-muted-foreground">{tx.posted_date}</div>
                      </div>
                      <span className={`ml-auto shrink-0 font-mono font-semibold ${isCredit ? "text-positive" : "text-foreground"}`}>
                        {isCredit ? "+" : "−"}
                        {money(amount)}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 lg:flex-nowrap">
                      {isVitaPick(tx.id) && (
                        <span className="flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold text-primary" title="Suggested by Vita">
                          {match && value.startsWith("match:") ? <Link2 className="h-3 w-3" /> : <Sparkles className="h-3 w-3" />}
                          Vita
                        </span>
                      )}
                      <select
                        aria-label={`What is “${tx.description}”?`}
                        value={value}
                        onChange={(e) => setPicked((p) => ({ ...p, [tx.id]: e.target.value }))}
                        className={selectClass}
                      >
                        <option value="">{suggesting && !match ? "Vita is thinking…" : isCredit ? "Choose income account…" : "Choose expense category…"}</option>
                        {match && <option value={`match:${match.matchId}`}>{match.label}</option>}
                        <optgroup label={isCredit ? "Income" : "Expenses"}>
                          {primary.map((c) => (
                            <option key={c.id} value={`acct:${c.id}`}>
                              {c.code} — {c.name}
                            </option>
                          ))}
                        </optgroup>
                        {isCredit && byType.other.length > 0 && (
                          <optgroup label="Owner money & loans">
                            {byType.other.map((c) => (
                              <option key={c.id} value={`acct:${c.id}`}>
                                {c.code} — {c.name}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                      <button
                        onClick={() => input && add([input])}
                        disabled={!input || isPending}
                        className="flex h-8 cursor-pointer items-center gap-1 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-default disabled:opacity-40"
                      >
                        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Add"}
                      </button>
                      <button
                        onClick={() => add([{ txId: tx.id, choice: { kind: "exclude" } }])}
                        disabled={isPending}
                        title="Leave out of your books (e.g. a transfer between your own accounts)"
                        className="h-8 cursor-pointer rounded-lg px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
                      >
                        Exclude
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Already handled */}
      {reviewed.length > 0 && (
        <div id="in-books" className="scroll-mt-20 rounded-2xl bg-foreground/[0.03] p-1.5 ring-1 ring-foreground/[0.06] transition-shadow duration-300">
          <div className="overflow-hidden rounded-xl bg-card">
            <div className="border-b border-border/60 px-6 py-4">
              <h3 className="font-heading text-sm font-semibold text-foreground">In your books</h3>
            </div>
            <div className="divide-y divide-border/50 text-xs">
              {reviewed.map((tx) => {
                const amount = Number(tx.amount);
                return (
                  <div key={tx.id} className="flex items-center justify-between gap-3 px-6 py-3">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-foreground">{tx.description}</div>
                      <div className="text-[11px] text-muted-foreground">{tx.posted_date}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-4">
                      <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${tx.status === "matched" ? "bg-positive/10 text-positive" : "bg-muted text-muted-foreground"}`}>
                        {tx.status === "matched" ? "Added" : "Excluded"}
                      </span>
                      <span className={`font-mono font-semibold ${amount > 0 ? "text-positive" : "text-foreground"}`}>
                        {amount > 0 ? "+" : "−"}
                        {money(amount)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {showConnectModal && <ConnectBankModal onClose={() => setShowConnectModal(false)} />}
    </div>
  );
}
