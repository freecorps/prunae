import { Layers, Cpu } from "lucide-react";
import { useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, Tooltip, XAxis, YAxis } from "recharts";
import {
  formatCredits,
  formatPercent,
  formatTokens,
  formatUsd,
  stageLabel,
  type SpendSlice,
} from "@/lib/use-costs-data";
import { SegmentedControl } from "@/components/common/segmented-control";

type Grouping = "stage" | "model";

interface SpendRow {
  key: string;
  label: string;
  usd: number;
  credits: number;
  calls: number;
  tokens: number;
  share: number;
}

/** Sums slices by stage or by model, largest spend first. */
function groupSpend(slices: readonly SpendSlice[], by: Grouping): SpendRow[] {
  const rows = new Map<string, SpendRow>();
  let total = 0;
  for (const slice of slices) {
    const key = by === "stage" ? slice.stage : slice.model;
    const row = rows.get(key) ?? {
      key,
      label: by === "stage" ? stageLabel(key) : key,
      usd: 0,
      credits: 0,
      calls: 0,
      tokens: 0,
      share: 0,
    };
    row.usd += slice.usd;
    row.credits += slice.credits;
    row.calls += slice.calls;
    row.tokens += slice.tokens;
    rows.set(key, row);
    total += slice.usd;
  }
  return [...rows.values()]
    .map((row) => ({ ...row, share: total > 0 ? row.usd / total : 0 }))
    .sort((a, b) => b.usd - a.usd);
}

export interface SpendBreakdownProps {
  spend: readonly SpendSlice[];
  /** What the numbers cover (`Last 7 days`, `Recent 20 reviews`). */
  scope: string;
}

/**
 * Where the money goes: one restrained horizontal bar per review stage (or model), monochrome, with the hovered bar
 * in ember and a ranked table carrying the exact figures. The chart itself never animates (it is data being read).
 */
export function SpendBreakdown({ spend, scope }: SpendBreakdownProps) {
  const [grouping, setGrouping] = useState<Grouping>("stage");
  const rows = useMemo(() => groupSpend(spend, grouping), [spend, grouping]);
  const total = rows.reduce(
    (acc, r) => ({ usd: acc.usd + r.usd, credits: acc.credits + r.credits, calls: acc.calls + r.calls }),
    { usd: 0, credits: 0, calls: 0 },
  );
  const chartHeight = Math.max(120, rows.length * 34 + 28);

  return (
    <section aria-label="Spend breakdown" className="rounded-xl border border-border bg-card">
      <header className="flex flex-wrap items-center gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h2 className="text-[13px] font-medium">Spend breakdown</h2>
          <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {scope} · {formatUsd(total.usd)} · {formatCredits(total.credits)} ·{" "}
            {Math.round(total.calls).toLocaleString("en-US")} calls
          </p>
        </div>
        <SegmentedControl
          className="ml-auto"
          label="Group spend by"
          variant="track"
          layoutId="spend-grouping"
          value={grouping}
          onChange={setGrouping}
          options={[
            { id: "stage", label: "Stage", icon: <Layers aria-hidden="true" /> },
            { id: "model", label: "Model", icon: <Cpu aria-hidden="true" /> },
          ]}
        />
      </header>

      {rows.length === 0 ? (
        <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
          No LLM calls recorded yet. Spend appears here as soon as a review runs.
        </p>
      ) : (
        <>
          <figure
            className="m-0 px-2 pt-3"
            aria-label={`Spend by ${grouping}`}
            style={{ height: chartHeight }}
            data-testid="spend-chart"
          >
            <BarChart
              responsive
              data={rows}
              layout="vertical"
              margin={{ top: 0, right: 16, bottom: 0, left: 0 }}
              barCategoryGap={8}
              style={{ width: "100%", height: "100%" }}
            >
              <CartesianGrid horizontal={false} stroke="var(--color-border)" strokeDasharray="2 3" />
              <XAxis
                type="number"
                tickFormatter={(v: number) => `$${v}`}
                tick={{ fontSize: 10.5, fill: "var(--color-muted-foreground)", fontFamily: "var(--font-mono)" }}
                axisLine={false}
                tickLine={false}
              />
              <YAxis
                type="category"
                dataKey="label"
                width={grouping === "stage" ? 104 : 176}
                tick={{ fontSize: 11.5, fill: "var(--color-muted-foreground)" }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                cursor={{ fill: "var(--color-accent)", opacity: 0.6 }}
                isAnimationActive={false}
                content={({ active, payload }) => (
                  <SpendTooltip active={Boolean(active)} row={payload?.[0]?.payload as SpendRow | undefined} />
                )}
              />
              <Bar
                dataKey="usd"
                name="USD"
                fill="var(--color-foreground)"
                fillOpacity={0.72}
                radius={[0, 3, 3, 0]}
                maxBarSize={18}
                isAnimationActive={false}
                activeBar={{ fill: "var(--color-ember)", fillOpacity: 1 }}
              />
            </BarChart>
          </figure>

          <table className="w-full border-t border-border text-[12.5px]" aria-label={`Spend by ${grouping} table`}>
            <thead>
              <tr className="border-b border-border/60 text-[10.5px] font-medium tracking-wide text-muted-foreground uppercase">
                <th scope="col" className="py-1.5 pl-4 text-left font-medium">
                  {grouping === "stage" ? "Stage" : "Model"}
                </th>
                <th scope="col" className="py-1.5 text-right font-medium">
                  Share
                </th>
                <th scope="col" className="py-1.5 text-right font-medium">
                  USD
                </th>
                <th scope="col" className="py-1.5 text-right font-medium">
                  Credits
                </th>
                <th scope="col" className="py-1.5 pr-4 text-right font-medium">
                  Calls
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="border-b border-border/60 last:border-0">
                  <th
                    scope="row"
                    className={`py-1.5 pl-4 text-left font-normal ${grouping === "model" ? "font-mono text-[12px]" : ""}`}
                  >
                    {row.label}
                  </th>
                  <td className="py-1.5 text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
                    {formatPercent(row.share)}
                  </td>
                  <td className="py-1.5 text-right font-mono tabular-nums">{formatUsd(row.usd)}</td>
                  <td className="py-1.5 text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
                    {formatCredits(row.credits)}
                  </td>
                  <td className="py-1.5 pr-4 text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
                    {Math.round(row.calls).toLocaleString("en-US")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function SpendTooltip({ active, row }: { active: boolean; row: SpendRow | undefined }) {
  if (!active || !row) return null;
  return (
    <div className="min-w-44 rounded-md border border-border bg-popover px-2.5 py-2 text-[12px] text-popover-foreground shadow-md">
      <p className="mb-1.5 font-medium">{row.label}</p>
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-0.5 font-mono text-[11.5px] tabular-nums">
        <dt className="font-sans text-muted-foreground">Spend</dt>
        <dd className="text-right">{formatUsd(row.usd)}</dd>
        <dt className="font-sans text-muted-foreground">Credits</dt>
        <dd className="text-right">{formatCredits(row.credits)}</dd>
        <dt className="font-sans text-muted-foreground">Calls</dt>
        <dd className="text-right">{Math.round(row.calls).toLocaleString("en-US")}</dd>
        <dt className="font-sans text-muted-foreground">Tokens</dt>
        <dd className="text-right">{formatTokens(row.tokens)}</dd>
        <dt className="font-sans text-muted-foreground">Share</dt>
        <dd className="text-right">{formatPercent(row.share)}</dd>
      </dl>
    </div>
  );
}
