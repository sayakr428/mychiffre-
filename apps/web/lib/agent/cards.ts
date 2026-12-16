/**
 * Presentation tools: the model calls these to show results visually in the chat
 * (charts, KPI tiles, step lists, tables) instead of describing numbers in prose.
 * The server validates the arguments into a Card and hands it to the browser to render;
 * nothing on the page is touched, so these never need approval.
 */

export type CardFormat = "currency" | "number" | "percent";
export type Tone = "good" | "bad" | "neutral";

export type ChartCard = {
  type: "chart";
  title: string;
  chart: "bar" | "line" | "bar_line";
  labels: string[];
  series: { name: string; values: number[]; as: "bar" | "line" }[];
  format: CardFormat;
};
export type MetricsCard = { type: "metrics"; items: { label: string; value: string; note?: string; tone: Tone }[] };
export type StepsCard = {
  type: "steps";
  title: string;
  steps: { text: string; status: "done" | "in_progress" | "pending" | "failed" }[];
  note?: string;
};
export type TableCard = { type: "table"; title: string; columns: string[]; rows: string[][] };
export type Card = ChartCard | MetricsCard | StepsCard | TableCard;

const FORMAT = { type: "string", enum: ["currency", "number", "percent"], description: "How to format values. Default currency." };

export const CARD_TOOLS = [
  {
    name: "show_chart",
    description:
      "Show a chart in the chat. Use whenever the answer involves numbers over time or a comparison (cash flow by month, income vs expenses, spend by category). " +
      "Get real numbers from data tools first — never invent them. bar_line draws bar series as bars and any series with as:'line' as a line on top (e.g. income & expenses bars + net cash flow line).",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        chart: { type: "string", enum: ["bar", "line", "bar_line"] },
        labels: { type: "array", items: { type: "string" }, description: "X-axis labels, e.g. ['May','Jun','Jul'] or category names." },
        series: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              values: { type: "array", items: { type: "number" }, description: "One value per label." },
              as: { type: "string", enum: ["bar", "line"] },
            },
            required: ["name", "values"],
          },
        },
        format: FORMAT,
      },
      required: ["title", "chart", "labels", "series"],
    },
  },
  {
    name: "show_metrics",
    description: "Show 2–4 KPI tiles (e.g. 'Overdue invoices: 3', 'Net profit: $12,400'). Values are display strings, already formatted.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              label: { type: "string" },
              value: { type: "string" },
              note: { type: "string", description: "Short context, e.g. '2 reminders sent' or 'vs last month +12%'." },
              tone: { type: "string", enum: ["good", "bad", "neutral"] },
            },
            required: ["label", "value"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "show_steps",
    description:
      "Show a numbered checklist for a multi-part request — first as a plan (status pending), and again at the end with what was done. Only mark a step done if it really happened.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        steps: {
          type: "array",
          items: {
            type: "object",
            properties: { text: { type: "string" }, status: { type: "string", enum: ["done", "in_progress", "pending", "failed"] } },
            required: ["text", "status"],
          },
        },
        note: { type: "string" },
      },
      required: ["title", "steps"],
    },
  },
  {
    name: "show_table",
    description: "Show a compact table (≤20 rows), e.g. a list of overdue invoices with customer, due date and amount. Cells are display strings.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        columns: { type: "array", items: { type: "string" } },
        rows: { type: "array", items: { type: "array", items: { type: "string" } } },
      },
      required: ["title", "columns", "rows"],
    },
  },
] as const;

const CARD_TOOL_NAMES = new Set<string>(CARD_TOOLS.map((t) => t.name));

export function isCardTool(name: string) {
  return CARD_TOOL_NAMES.has(name);
}

export function cardToolSchemas() {
  return CARD_TOOLS.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } }));
}

const text = (v: unknown, max = 120) => String(v ?? "").trim().slice(0, max);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const rec = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);

/** Turns a presentation tool call into a Card, or explains what's wrong so the model can retry. */
export function buildCard(name: string, args: Record<string, unknown>): { card: Card } | { error: string } {
  switch (name) {
    case "show_chart": {
      const labels = arr(args.labels).slice(0, 36).map((l) => text(l, 24));
      const series = arr(args.series)
        .slice(0, 4)
        .map((s) => {
          const r = rec(s);
          return {
            name: text(r.name, 40),
            values: labels.map((_, i) => {
              const n = Number(arr(r.values)[i]);
              return Number.isFinite(n) ? n : 0;
            }),
            as: oneOf(r.as, ["bar", "line"] as const, "bar"),
          };
        });
      if (labels.length === 0 || series.length === 0) return { error: "show_chart needs at least one label and one series." };
      const chart = oneOf(args.chart, ["bar", "line", "bar_line"] as const, "bar");
      if (chart === "line") series.forEach((s) => (s.as = "line"));
      if (chart === "bar") series.forEach((s) => (s.as = "bar"));
      return { card: { type: "chart", title: text(args.title), chart, labels, series, format: oneOf(args.format, ["currency", "number", "percent"] as const, "currency") } };
    }
    case "show_metrics": {
      const items = arr(args.items)
        .slice(0, 4)
        .map((i) => {
          const r = rec(i);
          return { label: text(r.label, 40), value: text(r.value, 24), note: text(r.note, 60) || undefined, tone: oneOf(r.tone, ["good", "bad", "neutral"] as const, "neutral") };
        })
        .filter((i) => i.label && i.value);
      if (items.length === 0) return { error: "show_metrics needs at least one item with a label and value." };
      return { card: { type: "metrics", items } };
    }
    case "show_steps": {
      const steps = arr(args.steps)
        .slice(0, 12)
        .map((s) => {
          const r = rec(s);
          return { text: text(r.text, 160), status: oneOf(r.status, ["done", "in_progress", "pending", "failed"] as const, "pending") };
        })
        .filter((s) => s.text);
      if (steps.length === 0) return { error: "show_steps needs at least one step." };
      return { card: { type: "steps", title: text(args.title), steps, note: text(args.note, 200) || undefined } };
    }
    case "show_table": {
      const columns = arr(args.columns).slice(0, 6).map((c) => text(c, 30));
      const rows = arr(args.rows)
        .slice(0, 20)
        .map((r) => columns.map((_, i) => text(arr(r)[i], 60)));
      if (columns.length === 0) return { error: "show_table needs columns." };
      return { card: { type: "table", title: text(args.title), columns, rows } };
    }
  }
  return { error: `Unknown presentation tool "${name}".` };
}
