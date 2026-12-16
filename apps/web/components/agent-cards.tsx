"use client";

import { Check, Circle, Loader2, X } from "lucide-react";
import type { Card, CardFormat, ChartCard, MetricsCard, StepsCard, TableCard } from "@/lib/agent/cards";

/** Rich results the AI shows in chat: charts, KPI tiles, step lists and tables. */
export function AgentCard({ card }: { card: Card }) {
  switch (card.type) {
    case "chart":
      return <ChartView card={card} />;
    case "metrics":
      return <MetricsView card={card} />;
    case "steps":
      return <StepsView card={card} />;
    case "table":
      return <TableView card={card} />;
  }
}

const PALETTE = ["var(--series-income)", "var(--series-expense)", "var(--chart-2)", "var(--chart-4)"];
const LINE_COLOR = "var(--foreground)";

function fmt(n: number, format: CardFormat, compact = false) {
  if (format === "percent") return `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })}%`;
  const opts: Intl.NumberFormatOptions = compact
    ? { notation: "compact", maximumFractionDigits: 1 }
    : { maximumFractionDigits: format === "currency" ? 2 : 1, minimumFractionDigits: format === "currency" && !compact ? 0 : undefined };
  if (format === "currency") return n.toLocaleString(undefined, { style: "currency", currency: "USD", ...opts });
  return n.toLocaleString(undefined, opts);
}

function niceStep(range: number) {
  const raw = range / 4;
  const pow = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow;
}

function ChartView({ card }: { card: ChartCard }) {
  const W = 640;
  const H = 240;
  const pad = { top: 12, right: 12, bottom: 28, left: 52 };
  const all = card.series.flatMap((s) => s.values);
  const rawMax = Math.max(0, ...all);
  const rawMin = Math.min(0, ...all);
  const step = niceStep(rawMax - rawMin || 1);
  const max = Math.ceil(rawMax / step) * step || step;
  const min = Math.floor(rawMin / step) * step;
  const ticks: number[] = [];
  for (let v = min; v <= max + step / 2; v += step) ticks.push(v);

  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;
  const y = (v: number) => pad.top + plotH - ((v - min) / (max - min || 1)) * plotH;
  const slot = plotW / card.labels.length;
  const cx = (i: number) => pad.left + slot * i + slot / 2;
  const bars = card.series.filter((s) => s.as === "bar");
  const lines = card.series.filter((s) => s.as === "line");
  const groupW = Math.min(slot * 0.7, 26 * Math.max(1, bars.length));
  const barW = bars.length ? groupW / bars.length : 0;
  const labelEvery = Math.ceil(card.labels.length / 12);
  const colorOf = (name: string) => PALETTE[card.series.findIndex((s) => s.name === name) % PALETTE.length];

  return (
    <figure className="rounded-2xl bg-card p-4 ring-1 ring-foreground/[0.08]">
      <figcaption className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <span className="text-sm font-semibold">{card.title}</span>
        <span className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
          {card.series.map((s) => (
            <span key={s.name} className="flex items-center gap-1.5">
              {s.as === "line" ? (
                <span className="relative h-0.5 w-3.5" style={{ background: lines.length === 1 ? LINE_COLOR : colorOf(s.name) }}>
                  <span className="absolute top-1/2 left-1/2 size-1.5 -translate-1/2 rounded-full" style={{ background: lines.length === 1 ? LINE_COLOR : colorOf(s.name) }} />
                </span>
              ) : (
                <span className="size-2.5 rounded-sm" style={{ background: colorOf(s.name) }} />
              )}
              {s.name}
            </span>
          ))}
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-3 block h-auto w-full" role="img" aria-label={card.title}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.left} x2={W - pad.right} y1={y(t)} y2={y(t)} stroke="currentColor" strokeOpacity={t === 0 ? 0.25 : 0.08} />
            <text x={pad.left - 8} y={y(t)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px]">
              {fmt(t, card.format, true)}
            </text>
          </g>
        ))}
        {card.labels.map((label, i) => (
          <g key={`${label}-${i}`}>
            {bars.map((s, b) => {
              const v = s.values[i];
              const top = y(Math.max(0, v));
              const h = Math.max(v === 0 ? 0 : 1, Math.abs(y(v) - y(0)));
              return (
                <rect key={s.name} x={cx(i) - groupW / 2 + b * barW + 1} y={top} width={Math.max(2, barW - 2)} height={h} rx={2} fill={colorOf(s.name)}>
                  <title>{`${s.name} · ${label}: ${fmt(v, card.format)}`}</title>
                </rect>
              );
            })}
            {i % labelEvery === 0 && (
              <text x={cx(i)} y={H - 8} textAnchor="middle" className="fill-muted-foreground text-[10px]">
                {label}
              </text>
            )}
          </g>
        ))}
        {lines.map((s) => {
          const color = lines.length === 1 ? LINE_COLOR : colorOf(s.name);
          return (
            <g key={s.name}>
              <polyline points={s.values.map((v, i) => `${cx(i)},${y(v)}`).join(" ")} fill="none" stroke={color} strokeWidth={1.75} strokeLinejoin="round" />
              {s.values.map((v, i) => (
                <circle key={i} cx={cx(i)} cy={y(v)} r={3} fill={color}>
                  <title>{`${s.name} · ${card.labels[i]}: ${fmt(v, card.format)}`}</title>
                </circle>
              ))}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

const TONE = {
  good: "text-emerald-600 dark:text-emerald-400",
  bad: "text-red-600 dark:text-red-400",
  neutral: "text-muted-foreground",
};

function MetricsView({ card }: { card: MetricsCard }) {
  return (
    <div className={`grid gap-2.5 ${card.items.length >= 4 ? "grid-cols-2 lg:grid-cols-4" : card.items.length === 3 ? "grid-cols-3" : "grid-cols-2"}`}>
      {card.items.map((m) => (
        <div key={m.label} className="rounded-2xl bg-card p-3.5 ring-1 ring-foreground/[0.08]">
          <p className="truncate text-xs font-medium text-muted-foreground">{m.label}</p>
          <p className="mt-1.5 truncate text-2xl font-semibold tracking-tight tabular-nums">{m.value}</p>
          {m.note && <p className={`mt-1 truncate text-xs ${TONE[m.tone]}`}>{m.note}</p>}
        </div>
      ))}
    </div>
  );
}

function StepsView({ card }: { card: StepsCard }) {
  const done = card.steps.filter((s) => s.status === "done").length;
  const allDone = done === card.steps.length;
  return (
    <div className="rounded-2xl bg-card p-4 ring-1 ring-foreground/[0.08]">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-semibold">{card.title || "Plan"}</p>
        <span className="text-xs text-muted-foreground tabular-nums">
          {done}/{card.steps.length} done
        </span>
      </div>
      <ol className="mt-3 space-y-2">
        {card.steps.map((s, i) => (
          <li key={`${i}-${s.text}`} className="flex items-start gap-2.5 text-sm">
            <span
              className={`mt-px flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                s.status === "done"
                  ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                  : s.status === "failed"
                    ? "bg-destructive/15 text-destructive"
                    : s.status === "in_progress"
                      ? "bg-primary/15 text-primary"
                      : "bg-foreground/[0.06] text-muted-foreground"
              }`}
            >
              {s.status === "done" ? (
                <Check className="size-3" />
              ) : s.status === "failed" ? (
                <X className="size-3" />
              ) : s.status === "in_progress" ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                i + 1
              )}
            </span>
            <span className={s.status === "pending" ? "text-muted-foreground" : ""}>{s.text}</span>
          </li>
        ))}
      </ol>
      {card.note && (
        <p
          className={`mt-3 flex items-start gap-2 rounded-xl px-3 py-2 text-xs ${
            allDone ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : "bg-foreground/[0.04] text-muted-foreground"
          }`}
        >
          {allDone ? <Check className="mt-px size-3.5 shrink-0" /> : <Circle className="mt-px size-3.5 shrink-0" />}
          {card.note}
        </p>
      )}
    </div>
  );
}

function TableView({ card }: { card: TableCard }) {
  return (
    <div className="overflow-hidden rounded-2xl bg-card ring-1 ring-foreground/[0.08]">
      {card.title && <p className="px-4 pt-3.5 pb-2 text-sm font-semibold">{card.title}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-[13px]">
          <thead>
            <tr className="border-y border-border text-xs text-muted-foreground">
              {card.columns.map((c) => (
                <th key={c} className="px-4 py-2 font-medium whitespace-nowrap">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {card.rows.length === 0 ? (
              <tr>
                <td colSpan={card.columns.length} className="px-4 py-4 text-center text-muted-foreground">
                  Nothing to show.
                </td>
              </tr>
            ) : (
              card.rows.map((row, r) => (
                <tr key={r} className="border-b border-border/60 last:border-0">
                  {row.map((cell, c) => (
                    <td key={c} className={`px-4 py-2 ${/^[-$€£]?[\d,.]+%?$/.test(cell.replace(/\s/g, "")) ? "text-right tabular-nums" : ""}`}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
