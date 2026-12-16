"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronRight, Loader2, Maximize2, MessageSquare, Plus, Sparkles, Square, Trash2, X } from "lucide-react";
import { AgentPromptContext } from "@/components/agent-prompt-bar";
import { LogoMark } from "@/components/logo-mark";
import { Icons, type Icon } from "@/components/icons";
import { getAiPanelDataAction, type AiPanelData } from "@/lib/actions/ai-panel-actions";
import { LogView } from "@/components/agent-chat";
import { useVitaAgent, type LogItem } from "@/lib/agent/use-vita-agent";

/**
 * "AI Chats": the assistant behind the top-bar prompt. It's a separate instance from the
 * mascot (its own conversation and saved chats) but talks to the same /api/agent/step
 * backend, so both use the same model and API keys. Each chat is a full page at /chats/<id>;
 * when a task takes Vita to another page, a small floating view keeps progress and approvals visible.
 */

type SavedChat = { id: string; title: string; items: LogItem[]; updatedAt: number };

const CHATS_KEY = "vitacount-ai-chats";
const CHATS_LIMIT = 50;
const EXPANDED_KEY = "vitacount:ai-chats-expanded";
const VISIBLE = 8;
const STARTERS = [
  "What's my net profit this month?",
  "Which invoices are overdue?",
  "Record a $45 office supplies expense paid by card today",
  "Create an invoice for 3 hours of consulting at $150",
];

export const chatHref = (id: string) => `/chats/${id}`;

function newChatId() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Date.now());
}

function loadChats(): SavedChat[] {
  try {
    const raw = window.localStorage.getItem(CHATS_KEY);
    return raw ? (JSON.parse(raw) as SavedChat[]) : [];
  } catch {
    return [];
  }
}

function saveChats(chats: SavedChat[]) {
  try {
    window.localStorage.setItem(CHATS_KEY, JSON.stringify(chats));
  } catch {
    // storage full or unavailable — chats just won't persist this time
  }
}

function relativeTime(ts: number) {
  const mins = Math.round((Date.now() - ts) / 60_000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

type ChatsValue = {
  agent: ReturnType<typeof useVitaAgent>;
  chats: SavedChat[];
  chatId: string;
  /** the chat id in the URL when a chat page is open */
  pageChatId: string | null;
  activate: (id: string) => void;
  deleteChat: (id: string) => void;
  newChat: () => void;
};

const ChatsContext = createContext<ChatsValue | null>(null);

const NO_CALLBACKS = { onNarrate: () => {}, onReply: () => {}, onApprovalRequested: () => {} };
// The chat works in the background — no cursor, no clicking through pages; it just returns the result.
const BACKGROUND = { mode: "background" } as const;

export function AiChatsProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const agent = useVitaAgent(NO_CALLBACKS, BACKGROUND);
  const [chats, setChats] = useState<SavedChat[]>([]);
  const [chatId, setChatId] = useState(newChatId);
  const [miniOpen, setMiniOpen] = useState(false);

  const pageChatId = pathname.startsWith("/chats/") ? decodeURIComponent(pathname.slice("/chats/".length)) : null;
  const onChatPage = pathname === "/chats" || pageChatId !== null;

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reads persisted chats on mount; client-only to avoid an SSR hydration mismatch.
    setChats(loadChats());
  }, []);

  // Autosave the active chat (minus transient step lines) whenever it changes.
  useEffect(() => {
    const items = agent.log.filter((i) => i.kind !== "step");
    if (items.length === 0) return;
    const title = (items.find((i) => i.kind === "user") as Extract<LogItem, { kind: "user" }> | undefined)?.text.slice(0, 60) ?? "New chat";
    // eslint-disable-next-line react-hooks/set-state-in-effect -- derives saved chats from the log; the setState is this effect's whole job.
    setChats((prev) => {
      const next = [{ id: chatId, title, items, updatedAt: Date.now() }, ...prev.filter((c) => c.id !== chatId)].slice(0, CHATS_LIMIT);
      saveChats(next);
      return next;
    });
  }, [agent.log, chatId]);

  // A task that leaves the chat page keeps a floating view open so its progress and approvals stay visible.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- mirrors route + busy state into the floating view's visibility.
    if (onChatPage) setMiniOpen(false);
    else if (agent.busy) setMiniOpen(true);
  }, [onChatPage, agent.busy]);

  const { busy, reset, send } = agent;

  /** Makes `id` the active chat: loads it if saved, or starts it empty if it's new. */
  const activate = useCallback(
    (id: string) => {
      if (id === chatId || busy) return;
      reset(chats.find((c) => c.id === id)?.items ?? []);
      setChatId(id);
    },
    [busy, chatId, chats, reset],
  );

  const newChat = useCallback(() => {
    if (busy) return;
    router.push(chatHref(newChatId()));
  }, [busy, router]);

  const deleteChat = useCallback(
    (id: string) => {
      if (busy && id === chatId) return;
      setChats((prev) => {
        const next = prev.filter((c) => c.id !== id);
        saveChats(next);
        return next;
      });
      if (id === chatId) {
        reset([]);
        setChatId(newChatId());
        if (pageChatId === id) router.push("/chats");
      }
    },
    [busy, chatId, pageChatId, reset, router],
  );

  // The top-bar prompt: continues the open chat page, or starts a new chat and opens its page.
  const prompt = useMemo(
    () => ({
      busy,
      send: (text: string) => {
        if (busy || !text.trim()) return false;
        if (pageChatId !== chatId) {
          const id = newChatId();
          reset([]);
          setChatId(id);
          router.push(chatHref(id));
        }
        send(text);
        return true;
      },
    }),
    [busy, chatId, pageChatId, reset, router, send],
  );

  return (
    <AgentPromptContext.Provider value={prompt}>
      <ChatsContext.Provider value={{ agent, chats, chatId, pageChatId, activate, deleteChat, newChat }}>
        {children}
        {miniOpen && !onChatPage && <MiniChat onClose={() => setMiniOpen(false)} />}
      </ChatsContext.Provider>
    </AgentPromptContext.Provider>
  );
}

function useChats() {
  const ctx = useContext(ChatsContext);
  if (!ctx) throw new Error("useChats must be used inside AiChatsProvider");
  return ctx;
}

function Composer({ large = false, autoFocus = false }: { large?: boolean; autoFocus?: boolean }) {
  const { agent } = useChats();
  const [input, setInput] = useState("");
  const pendingApproval = agent.log.some((i) => i.kind === "approval" && i.status === "pending");

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!input.trim()) return;
        agent.send(input);
        setInput("");
      }}
    >
      <div
        className={`flex items-center gap-2 bg-card ring-1 ring-foreground/[0.1] focus-within:ring-primary/50 ${
          large ? "rounded-3xl p-2 pl-5 shadow-soft" : "rounded-2xl p-1.5 pl-3.5"
        }`}
      >
        <input
          autoFocus={autoFocus}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={pendingApproval ? "Say yes, no, or what to change…" : agent.busy ? "Working — Esc to stop" : "Ask Vita anything…"}
          disabled={agent.busy && !pendingApproval}
          className={`min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed ${large ? "py-2.5 text-[15px]" : "py-1.5 text-sm"}`}
        />
        {agent.busy && !pendingApproval ? (
          <button
            type="button"
            onClick={agent.stop}
            title="Stop (Esc)"
            className={`flex shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background ${large ? "size-10" : "size-8"}`}
          >
            <Square className="size-3 fill-current" />
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            title="Send"
            className={`flex shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity disabled:cursor-default disabled:opacity-30 ${large ? "size-10" : "size-8"}`}
          >
            <ArrowUp className="size-4" />
          </button>
        )}
      </div>
    </form>
  );
}

function Thinking() {
  return (
    <div className="flex items-center gap-2 pl-1 text-xs text-muted-foreground">
      <Loader2 className="size-3.5 animate-spin" /> Thinking…
    </div>
  );
}

const QUICK_ACTIONS: { label: string; prompt: string }[] = [
  { label: "Run a financial report", prompt: "Give me a financial report for this month: key numbers, a cash flow chart for the last 6 months, and top expenses." },
  { label: "Reconcile bank accounts", prompt: "Help me reconcile my bank accounts — show unmatched bank transactions and what they likely match." },
  { label: "Overdue invoices", prompt: "Which invoices are overdue? Show them in a table with the total." },
  { label: "Categorize transactions", prompt: "Show my unmatched bank transactions and suggest a category for each." },
  { label: "Create journal entry", prompt: "Open a new journal entry." },
];

function QuickActions() {
  const { agent } = useChats();
  return (
    <div className="scrollbar-none -mx-1 mt-2.5 flex gap-2 overflow-x-auto px-1">
      {QUICK_ACTIONS.map((a) => (
        <button
          key={a.label}
          type="button"
          disabled={agent.busy}
          onClick={() => agent.send(a.prompt)}
          className="h-8 shrink-0 cursor-pointer rounded-full bg-card px-3.5 text-xs font-medium text-muted-foreground ring-1 ring-foreground/[0.1] transition-colors hover:text-foreground hover:ring-foreground/20 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}

function ChatHeader() {
  const { agent } = useChats();
  return (
    <div className="flex items-start gap-3 border-b border-border pb-4">
      <LogoMark className="size-10" />
      <div className="min-w-0 flex-1">
        <h1 className="font-heading text-lg font-semibold tracking-tight">MyChiffre AI</h1>
        <p className="text-sm text-muted-foreground">Your 24/7 accounting assistant. I can analyze, execute, and take action for you.</p>
      </div>
      <span
        className={`mt-1 flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ${
          agent.busy ? "bg-primary/10 text-primary" : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
        }`}
      >
        <span className={`size-1.5 rounded-full ${agent.busy ? "animate-pulse bg-primary" : "bg-emerald-500"}`} />
        {agent.busy ? "Working" : "Online"}
      </span>
    </div>
  );
}

/** The full-page chat at /chats/<id>, laid out like ChatGPT / Claude, with the automation panel alongside. */
export function AiChatPage({ id }: { id: string | null }) {
  const router = useRouter();
  const { agent, chatId, activate } = useChats();
  const endRef = useRef<HTMLDivElement>(null);

  // /chats with no id starts a fresh chat at its own URL.
  useEffect(() => {
    if (id === null) router.replace(chatHref(newChatId()));
    else activate(id);
  }, [id, activate, router]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [agent.log, agent.phase]);

  const ready = id !== null && id === chatId;
  const empty = ready && agent.log.length === 0;

  return (
    <div data-vita-ui className="-mt-2 flex min-h-[calc(100dvh-10rem)] gap-6">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="mx-auto w-full max-w-3xl">
          <ChatHeader />
        </div>
        {!ready ? null : empty ? (
          <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center pb-10">
            <div className="flex flex-col items-center text-center">
              <h2 className="font-heading text-2xl font-semibold tracking-tight">How can I help?</h2>
              <p className="mt-1.5 max-w-md text-sm text-muted-foreground">
                Ask about your numbers and I&apos;ll chart them, or tell me what to do. I do it on screen and ask before saving anything.
              </p>
            </div>
            <div className="mt-8">
              <Composer large autoFocus />
              <QuickActions />
            </div>
            <div className="mt-6 grid gap-2 sm:grid-cols-2">
              {STARTERS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => agent.send(s)}
                  className="cursor-pointer rounded-2xl bg-foreground/[0.04] px-4 py-3 text-left text-sm text-muted-foreground ring-1 ring-foreground/[0.06] transition-colors hover:bg-foreground/[0.08] hover:text-foreground"
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            <div className="mx-auto w-full max-w-3xl flex-1 space-y-4 pt-5 pb-6 text-[15px]">
              <LogView items={agent.log} onApprove={agent.resolveApproval} />
              {agent.phase === "thinking" && <Thinking />}
              <div ref={endRef} />
            </div>
            <div className="sticky bottom-0 -mx-4 bg-gradient-to-t from-surface via-surface to-transparent px-4 pt-6 pb-4 md:-mx-8 md:px-8 xl:mr-0 xl:pr-0">
              <div className="mx-auto w-full max-w-3xl">
                <Composer large autoFocus />
                <QuickActions />
              </div>
            </div>
          </>
        )}
      </div>
      <AutomationPanel />
    </div>
  );
}

const HOME_ACTIONS: { label: string; icon: Icon; prompt: string }[] = [
  { label: "Financial report", icon: Icons.reports, prompt: QUICK_ACTIONS[0].prompt },
  { label: "Reconcile banks", icon: Icons.reconciliation, prompt: QUICK_ACTIONS[1].prompt },
  { label: "Overdue invoices", icon: Icons.invoice, prompt: QUICK_ACTIONS[2].prompt },
  { label: "Categorize", icon: Icons.transactions, prompt: QUICK_ACTIONS[3].prompt },
  { label: "Journal entry", icon: Icons.ledger, prompt: QUICK_ACTIONS[4].prompt },
];

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? "Working late" : h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

/**
 * The dashboard: a calm, Claude-style starting point — greeting, one big prompt, a few
 * one-tap tasks. Sending opens a new full-page chat (the same flow as the top-bar prompt).
 */
export function AiHome({ firstName }: { firstName: string | null }) {
  const prompt = useContext(AgentPromptContext);
  const [input, setInput] = useState("");
  const busy = prompt?.busy ?? false;

  const submit = (text: string) => {
    if (prompt?.send(text)) setInput("");
  };

  return (
    <div data-vita-ui className="flex min-h-[calc(100dvh-11rem)] flex-col items-center justify-center pb-16">
      <div className="w-full max-w-2xl">
        <h1 className="flex items-center justify-center gap-3 text-center font-heading text-3xl font-semibold tracking-tight sm:text-[2.6rem] sm:leading-tight">
          <LogoMark className="size-9 shrink-0 sm:size-11" />
          {/* time-of-day greeting is the viewer's local time, so it may differ from the server render */}
          <span suppressHydrationWarning>
            {greeting()}
            {firstName ? `, ${firstName}` : ""}
          </span>
        </h1>
        <p className="mt-3 text-center text-sm text-muted-foreground">
          Your agentic finance assistant — ask about your numbers, or hand Vita the work.
        </p>

        <form
          className="mt-9"
          onSubmit={(e) => {
            e.preventDefault();
            submit(input);
          }}
        >
          <div className="rounded-2xl bg-card p-3 shadow-soft ring-1 ring-foreground/[0.1] transition-shadow focus-within:ring-primary/50">
            <textarea
              autoFocus
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submit(input);
                }
              }}
              placeholder="How can I help you today?"
              className="block max-h-48 min-h-[3.25rem] w-full resize-none bg-transparent px-1.5 pt-1 text-[15px] outline-none placeholder:text-muted-foreground"
            />
            <div className="mt-2 flex items-center gap-2">
              <span className="flex h-7 items-center gap-1.5 rounded-lg bg-primary/10 px-2.5 text-xs font-medium text-primary">
                <Sparkles className="size-3.5" />
                Agent
              </span>
              <span className="hidden text-xs text-muted-foreground sm:inline">Reads your books · acts on screen · asks before saving</span>
              <button
                type="submit"
                disabled={!input.trim() || busy}
                title="Send"
                className="ml-auto flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-primary text-primary-foreground transition-opacity disabled:cursor-default disabled:opacity-30"
              >
                {busy ? <Loader2 className="size-4 animate-spin" /> : <ArrowUp className="size-4" />}
              </button>
            </div>
          </div>
        </form>

        <div className="mt-5 flex flex-wrap justify-center gap-2">
          {HOME_ACTIONS.map((a) => (
            <button
              key={a.label}
              type="button"
              disabled={busy}
              onClick={() => submit(a.prompt)}
              className="flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-card px-3 text-[13px] text-muted-foreground ring-1 ring-foreground/[0.1] transition-colors hover:text-foreground hover:ring-foreground/20 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <a.icon className="size-4 text-brand" />
              {a.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

const ACTIVITY_DOT: Record<string, string> = {
  auto_executed: "bg-emerald-500",
  approved: "bg-emerald-500",
  proposed: "bg-amber-500",
  rejected: "bg-red-500",
  reversed: "bg-slate-400",
};

function timeAgo(iso: string) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? relativeTime(t) : "";
}

type TaskRow = { text: string; status: "done" | "in_progress" | "pending" | "failed" };

/** "Automation & Activity": what the AI is doing now, quick lists from the books, and the agent audit trail. */
function AutomationPanel() {
  const { agent } = useChats();
  const [tab, setTab] = useState<"tasks" | "lists" | "activity">("tasks");
  const [data, setData] = useState<AiPanelData | null>(null);

  // Refresh counts on load and whenever a task finishes.
  useEffect(() => {
    if (agent.busy) return;
    let alive = true;
    getAiPanelDataAction()
      .then((d) => {
        if (alive) setData(d);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [agent.busy]);

  // Current tasks: the latest checklist the AI showed, or the live steps of the current request.
  const lastUser = agent.log.findLastIndex((i) => i.kind === "user");
  const current = lastUser === -1 ? [] : agent.log.slice(lastUser);
  let tasks: TaskRow[] = [];
  for (const item of current) {
    if (item.kind === "card" && item.card.type === "steps") tasks = item.card.steps;
  }
  if (tasks.length === 0) {
    tasks = current
      .filter((i): i is Extract<LogItem, { kind: "step" }> => i.kind === "step")
      .slice(-6)
      .map((s) => ({ text: s.text, status: s.status === "running" ? "in_progress" : s.status === "failed" ? "failed" : "done" }));
  }
  const done = tasks.filter((t) => t.status === "done").length;
  const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;

  const money = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  const lists = [
    {
      label: "Overdue invoices",
      value: data ? String(data.overdueInvoices.count) : "–",
      hint: data ? money(data.overdueInvoices.amount) : "",
      dot: "bg-red-500",
      prompt: "Which invoices are overdue? Show them in a table with the total.",
    },
    {
      label: "Unpaid bills",
      value: data ? String(data.unpaidBills.count) : "–",
      hint: data ? money(data.unpaidBills.amount) : "",
      dot: "bg-amber-500",
      prompt: "Which bills are unpaid? Show them in a table sorted by due date.",
    },
    {
      label: "Unmatched bank transactions",
      value: data ? String(data.unmatchedBankLines) : "–",
      hint: "",
      dot: "bg-amber-500",
      prompt: "Show my unmatched bank transactions in a table and suggest a category for each.",
    },
    {
      label: "Expenses this month",
      value: data ? money(data.monthExpenses) : "–",
      hint: "",
      dot: "bg-primary",
      prompt: "Show my top expenses this month as a bar chart by category.",
    },
    { label: "Cash flow", value: "6 mo", hint: "", dot: "bg-primary", prompt: "Show my cash flow for the last 6 months." },
  ];

  return (
    <aside className="sticky top-20 hidden h-[calc(100dvh-7.5rem)] w-80 shrink-0 flex-col overflow-hidden rounded-2xl border border-border bg-card xl:flex">
      <div className="flex items-center gap-2 px-4 pt-4">
        <Sparkles aria-hidden="true" className="size-4 text-amber-500" />
        <p className="text-sm font-semibold">Automation &amp; Activity</p>
      </div>
      <div role="tablist" className="mt-3 flex border-b border-border px-4 text-[13px]">
        {(["tasks", "lists", "activity"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`-mb-px flex-1 cursor-pointer border-b-2 py-2 font-medium capitalize transition-colors ${
              tab === t ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {tab === "tasks" && (
          <div>
            <div className="flex items-center gap-2 text-[13px] font-medium">
              Automation status
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                  agent.busy ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-foreground/[0.06] text-muted-foreground"
                }`}
              >
                {agent.phase === "approval" ? "Waiting for you" : agent.busy ? "Running" : "Idle"}
              </span>
            </div>
            <div className="mt-3 flex items-center gap-3">
              <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-foreground/[0.08]">
                <div
                  className={`h-full rounded-full bg-primary transition-all duration-500 ${agent.busy && tasks.length === 0 ? "animate-pulse" : ""}`}
                  style={{ width: tasks.length ? `${pct}%` : agent.busy ? "33%" : "0%" }}
                />
              </div>
              <span className="w-9 text-right text-[11px] text-muted-foreground tabular-nums">{tasks.length ? `${pct}%` : ""}</span>
            </div>
            <p className="mt-5 text-[13px] font-semibold">Current tasks</p>
            {tasks.length === 0 ? (
              <p className="mt-2 text-xs text-muted-foreground">Nothing running. Ask for a report or give me a few things to do.</p>
            ) : (
              <ul className="mt-2 divide-y divide-border">
                {tasks.map((t, i) => (
                  <li key={`${i}-${t.text}`} className="flex items-start gap-2.5 py-2.5 text-[13px]">
                    <span className="mt-0.5">
                      {t.status === "in_progress" ? (
                        <Loader2 className="size-3.5 animate-spin text-primary" />
                      ) : (
                        <span
                          className={`block size-2.5 rounded-full ${
                            t.status === "done" ? "bg-emerald-500" : t.status === "failed" ? "bg-red-500" : "border border-muted-foreground/50"
                          }`}
                        />
                      )}
                    </span>
                    <span className={`min-w-0 flex-1 ${t.status === "pending" ? "text-muted-foreground" : ""}`}>{t.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === "lists" && (
          <ul className="space-y-1">
            {lists.map((l) => (
              <li key={l.label}>
                <button
                  type="button"
                  disabled={agent.busy}
                  onClick={() => agent.send(l.prompt)}
                  className="group flex w-full cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors hover:bg-foreground/[0.04] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <span className={`size-2 shrink-0 rounded-full ${l.dot}`} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px]">{l.label}</span>
                    {l.hint && <span className="block text-[11px] text-muted-foreground">{l.hint}</span>}
                  </span>
                  <span className="text-[13px] font-semibold tabular-nums">{l.value}</span>
                  <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                </button>
              </li>
            ))}
          </ul>
        )}

        {tab === "activity" && (
          <div>
            {!data || data.activity.length === 0 ? (
              <p className="text-xs text-muted-foreground">No agent activity yet. Approved actions and automations are logged here.</p>
            ) : (
              <ul className="space-y-3">
                {data.activity.map((a) => (
                  <li key={a.id} className="flex items-start gap-2.5 text-[13px]">
                    <span className={`mt-1.5 size-2 shrink-0 rounded-full ${ACTIVITY_DOT[a.status] ?? "bg-primary"}`} />
                    <span className="min-w-0 flex-1 leading-snug">{a.text}</span>
                    <span className="shrink-0 text-[11px] text-muted-foreground">{timeAgo(a.at)}</span>
                  </li>
                ))}
              </ul>
            )}
            <Link href="/agents" className="mt-4 inline-block text-xs font-medium text-primary hover:underline">
              View all activity
            </Link>
          </div>
        )}
      </div>
    </aside>
  );
}

/** Floating view of the active chat while a task has taken Vita to another page. */
function MiniChat({ onClose }: { onClose: () => void }) {
  const { agent, chats, chatId } = useChats();
  const scrollRef = useRef<HTMLDivElement>(null);
  const title = chats.find((c) => c.id === chatId)?.title ?? "New chat";

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [agent.log, agent.phase]);

  return (
    <section
      data-vita-ui
      aria-label="AI chat in progress"
      className="animate-pop-in fixed right-3 bottom-3 z-40 flex max-h-[min(560px,calc(100dvh-5rem))] w-[min(380px,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-2xl border border-border bg-popover shadow-soft md:right-5"
    >
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Sparkles aria-hidden="true" className="size-4 shrink-0 text-violet-500 dark:text-violet-400" />
        <p className="min-w-0 flex-1 truncate text-sm font-semibold">{title}</p>
        <Link
          href={chatHref(chatId)}
          title="Open full chat"
          aria-label="Open full chat"
          className="flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
        >
          <Maximize2 className="size-3.5" />
        </Link>
        <button
          type="button"
          onClick={onClose}
          title="Hide"
          aria-label="Hide chat"
          className="flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      </header>
      <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-3 py-3">
        <LogView items={agent.log} onApprove={agent.resolveApproval} />
        {agent.phase === "thinking" && <Thinking />}
      </div>
      <div className="p-2 pt-0">
        <Composer />
      </div>
    </section>
  );
}

/** The expandable "AI Chats" group in the sidebar: every saved chat, newest first. */
export function AiChatsNav({ collapsed, onNavigate }: { collapsed: boolean; onNavigate?: () => void }) {
  const ctx = useContext(ChatsContext);
  const [expanded, setExpanded] = useState(true);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    try {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reads a persisted UI preference on mount; client-only to avoid an SSR hydration mismatch.
      setExpanded(window.localStorage.getItem(EXPANDED_KEY) !== "0");
    } catch {
      // localStorage unavailable — keep it expanded.
    }
  }, []);

  if (!ctx) return null;
  const { agent, chats, chatId, pageChatId, deleteChat, newChat } = ctx;
  const busy = agent.busy;

  function toggle() {
    setExpanded((prev) => {
      try {
        window.localStorage.setItem(EXPANDED_KEY, prev ? "0" : "1");
      } catch {
        // ignore
      }
      return !prev;
    });
  }

  if (collapsed) {
    return (
      <div className="flex flex-col gap-px">
        <div className="mx-auto mb-1 h-px w-5 bg-sidebar-border" aria-hidden="true" />
        <Link
          href={chats[0] ? chatHref(chats[0].id) : "/chats"}
          title="AI Chats"
          aria-label="AI Chats"
          className={`flex h-8 items-center justify-center rounded-lg transition-colors duration-150 ${
            pageChatId ? "bg-sidebar-accent text-primary" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
          }`}
        >
          <MessageSquare className="size-[17px]" />
        </Link>
      </div>
    );
  }

  const visible = showAll ? chats : chats.slice(0, VISIBLE);

  return (
    <div className="flex flex-col gap-px">
      <div className="mb-1 flex items-center gap-1 pr-1">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          className="flex h-6 min-w-0 flex-1 items-center gap-1 rounded-md px-2.5 text-left text-[11.5px] font-medium text-muted-foreground/70 transition-colors hover:text-foreground"
        >
          <span>AI Chats</span>
          {chats.length > 0 && <span className="text-muted-foreground/50">{chats.length}</span>}
          <ChevronRight className={`size-3 transition-transform duration-150 ${expanded ? "rotate-90" : ""}`} />
        </button>
        <button
          type="button"
          onClick={() => {
            newChat();
            onNavigate?.();
          }}
          disabled={busy}
          title="New chat"
          aria-label="New chat"
          className="flex size-5 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Plus className="size-3.5" />
        </button>
      </div>

      {expanded &&
        (chats.length === 0 ? (
          <p className="px-2.5 py-1 text-[12px] text-muted-foreground/70">Chats from the top bar will appear here.</p>
        ) : (
          <>
            {visible.map((chat) => {
              const active = chat.id === pageChatId;
              const locked = busy && chat.id !== chatId;
              const lastReply = [...chat.items].reverse().find((i): i is Extract<LogItem, { kind: "vita" }> => i.kind === "vita");
              return (
                <div
                  key={chat.id}
                  className={`group flex items-center gap-1 rounded-lg py-1.5 pr-1 transition-colors duration-150 ${
                    active ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                  } ${locked ? "opacity-50" : ""}`}
                >
                  <Link
                    href={chatHref(chat.id)}
                    onClick={(e) => {
                      if (locked) e.preventDefault();
                      else onNavigate?.();
                    }}
                    aria-current={active ? "page" : undefined}
                    title={locked ? "Wait for the current task to finish" : chat.title}
                    className={`flex min-w-0 flex-1 items-start gap-2.5 pl-2.5 text-[13px] outline-none ${locked ? "cursor-not-allowed" : ""}`}
                  >
                    <MessageSquare className={`mt-0.5 size-[15px] shrink-0 ${active ? "text-primary" : "text-muted-foreground/80"}`} />
                    <span className="min-w-0 flex-1 leading-tight">
                      <span className="flex items-baseline gap-2">
                        <span className="min-w-0 flex-1 truncate">{chat.title || "New chat"}</span>
                        <span className="shrink-0 text-[10.5px] text-muted-foreground/70 group-hover:hidden">{relativeTime(chat.updatedAt)}</span>
                      </span>
                      {lastReply && <span className="mt-0.5 block truncate text-[11.5px] text-muted-foreground/70">{lastReply.text}</span>}
                    </span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => deleteChat(chat.id)}
                    disabled={busy && chat.id === chatId}
                    title="Delete chat"
                    aria-label={`Delete chat: ${chat.title}`}
                    className="hidden size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive group-hover:flex disabled:opacity-40"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              );
            })}
            {chats.length > VISIBLE && (
              <button
                type="button"
                onClick={() => setShowAll((v) => !v)}
                className="h-7 rounded-lg px-2.5 text-left text-[12px] text-muted-foreground transition-colors hover:text-foreground"
              >
                {showAll ? "Show less" : `Show all (${chats.length})`}
              </button>
            )}
          </>
        ))}
      {expanded && (
        <button
          type="button"
          onClick={() => {
            newChat();
            onNavigate?.();
          }}
          disabled={busy}
          className="mt-2 flex h-9 items-center justify-center gap-2 rounded-xl bg-primary text-[13px] font-medium text-primary-foreground shadow-soft-sm transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="size-4" /> New chat
        </button>
      )}
    </div>
  );
}
