import { Layers, Cpu } from "lucide-react";
import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import {
  formatCredits,
  formatPercent,
  formatUsd,
  stageLabel,
  type DataStatus,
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
  /** Totals show only once `ready`: an unknown spend is not $0.00. */
  status: DataStatus;
}

/** Ember shades for the largest slices, then neutral greys: one hue family, ranked by intensity. */
const SLICE_TONES = [
  "bg-ember",
  "bg-ember/65",
  "bg-ember/40",
  "bg-foreground/35",
  "bg-foreground/22",
  "bg-foreground/14",
] as const;

function sliceTone(index: number): string {
  return SLICE_TONES[Math.min(index, SLICE_TONES.length - 1)] ?? "bg-foreground/14";
}

/**
 * Where the money goes, in one block: the total, a 100% stacked bar for the proportions at a glance, and a ranked
 * table whose share column carries its own inline bar (the old chart and table said the same thing twice). Data
 * being read never animates; only hover highlights a slice.
 */
export function SpendBreakdown({ spend, scope, status }: SpendBreakdownProps) {
  const [grouping, setGrouping] = useState<Grouping>("stage");
  const [hovered, setHovered] = useState<string | null>(null);
  const rows = useMemo(() => groupSpend(spend, grouping), [spend, grouping]);
  const total = rows.reduce(
    (acc, r) => ({ usd: acc.usd + r.usd, credits: acc.credits + r.credits, calls: acc.calls + r.calls }),
    { usd: 0, credits: 0, calls: 0 },
  );

  return (
    <section
      aria-label="Spend breakdown"
      aria-busy={status === "loading"}
      className="overflow-hidden rounded-xl border border-border bg-card"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 pt-3.5">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <h2 className="text-[13px] font-medium">Spend</h2>
          <span className="font-mono text-xl tracking-tight tabular-nums">
            {status === "ready" ? formatUsd(total.usd) : <span className="text-muted-foreground">—</span>}
          </span>
          {status === "ready" ? (
            <p className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {scope} · {formatCredits(total.credits)} · {Math.round(total.calls).toLocaleString("en-US")} calls
            </p>
          ) : null}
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

      {status !== "ready" || rows.length === 0 ? (
        <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">
          {status === "loading"
            ? "Loading spend…"
            : status === "unavailable"
              ? "Spend could not be loaded."
              : "No LLM calls recorded yet. Spend appears here as soon as a review runs."}
        </p>
      ) : (
        <>
          <figure
            className="mx-4 mt-3.5 mb-3 flex h-2.5 gap-0.5 overflow-hidden rounded-[3px]"
            aria-label={`Spend by ${grouping}: ${rows.map((r) => `${r.label} ${formatPercent(r.share)}`).join(", ")}`}
            data-testid="spend-chart"
          >
            {rows.map((row, index) =>
              row.share > 0 ? (
                <span
                  key={row.key}
                  title={`${row.label} · ${formatUsd(row.usd)} · ${formatPercent(row.share)}`}
                  onPointerEnter={() => setHovered(row.key)}
                  onPointerLeave={() => setHovered(null)}
                  className={cn(
                    "h-full transition-opacity duration-150",
                    sliceTone(index),
                    hovered !== null && hovered !== row.key && "opacity-40",
                  )}
                  style={{ flexGrow: row.share, flexBasis: 0, minWidth: 2 }}
                />
              ) : null,
            )}
          </figure>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-[12.5px]" aria-label={`Spend by ${grouping} table`}>
              <thead>
                <tr className="border-y border-border text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  <th scope="col" className="h-8 pl-4 text-left font-medium">
                    {grouping === "stage" ? "Stage" : "Model"}
                  </th>
                  <th scope="col" className="h-8 w-[34%] pl-4 text-left font-medium">
                    Share
                  </th>
                  <th scope="col" className="h-8 text-right font-medium">
                    USD
                  </th>
                  <th scope="col" className="h-8 text-right font-medium">
                    Credits
                  </th>
                  <th scope="col" className="h-8 pr-4 text-right font-medium">
                    Calls
                  </th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, index) => (
                  <tr
                    key={row.key}
                    onPointerEnter={() => setHovered(row.key)}
                    onPointerLeave={() => setHovered(null)}
                    className={cn(
                      "border-b border-border/60 transition-colors duration-150 last:border-0",
                      hovered === row.key && "bg-accent/40",
                    )}
                  >
                    <th
                      scope="row"
                      className={cn(
                        "h-9 pl-4 text-left font-normal whitespace-nowrap",
                        grouping === "model" && "font-mono text-[12px]",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn("mr-2 inline-block size-2 rounded-[2px] align-[1px]", sliceTone(index))}
                      />
                      {row.label}
                    </th>
                    <td className="h-9 pl-4 whitespace-nowrap">
                      <span
                        aria-hidden="true"
                        className="inline-block h-1.5 w-[calc(100%-3rem)] overflow-hidden rounded-full bg-muted align-middle"
                      >
                        <span
                          className={cn("block h-full origin-left rounded-full", sliceTone(index))}
                          style={{ transform: `scaleX(${row.share})` }}
                        />
                      </span>
                      <span className="ml-3 inline-block w-9 text-right align-middle font-mono text-[11.5px] text-muted-foreground tabular-nums">
                        {formatPercent(row.share)}
                      </span>
                    </td>
                    <td className="h-9 pl-4 text-right font-mono tabular-nums">{formatUsd(row.usd)}</td>
                    <td className="h-9 pl-4 text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
                      {formatCredits(row.credits)}
                    </td>
                    <td className="h-9 pr-4 pl-4 text-right font-mono text-[11.5px] text-muted-foreground tabular-nums">
                      {Math.round(row.calls).toLocaleString("en-US")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
