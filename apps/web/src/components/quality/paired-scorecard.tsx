import { motion } from "motion/react";
import { EASE_OUT } from "@/lib/motion";
import { configSummary } from "./format";
import {
  compareArms,
  formatLatency,
  formatPointDelta,
  formatRatio,
  formatRelativeDelta,
  type ArmScore,
  type BacktestConfig,
  type Better,
} from "@/lib/use-quality-data";
import { formatUsd } from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";

interface MetricDef {
  id: string;
  label: string;
  hint: string;
  better: Better;
  /** Ratios are drawn against 1 and compared in percentage points; the rest against the larger arm. */
  ratio: boolean;
  value: (score: ArmScore) => number;
  format: (value: number) => string;
}

const METRICS: readonly MetricDef[] = [
  {
    id: "precision",
    label: "Precision",
    hint: "Posted findings that match a labelled issue",
    better: "higher",
    ratio: true,
    value: (s) => s.precision,
    format: (v) => formatRatio(v),
  },
  {
    id: "recall",
    label: "Recall",
    hint: "Labelled issues the arm found",
    better: "higher",
    ratio: true,
    value: (s) => s.recall,
    format: (v) => formatRatio(v),
  },
  {
    id: "f1",
    label: "F1",
    hint: "Harmonic mean of precision and recall",
    better: "higher",
    ratio: true,
    value: (s) => s.f1,
    format: (v) => formatRatio(v),
  },
  {
    id: "p50",
    label: "Latency p50",
    hint: "Median wall-clock time per PR",
    better: "lower",
    ratio: false,
    value: (s) => s.latencyP50Ms,
    format: formatLatency,
  },
  {
    id: "p90",
    label: "Latency p90",
    hint: "Slowest decile per PR",
    better: "lower",
    ratio: false,
    value: (s) => s.latencyP90Ms,
    format: formatLatency,
  },
  {
    id: "usd",
    label: "Spend",
    hint: "Estimated USD over every fixture",
    better: "lower",
    ratio: false,
    value: (s) => s.usd,
    format: formatUsd,
  },
  {
    id: "credits",
    label: "Plan credits",
    hint: "OpenDesign Cloud credits (0 outside a plan)",
    better: "lower",
    ratio: false,
    value: (s) => s.planCredits,
    format: (v) => `${v.toFixed(3)} cr`,
  },
];

const VERDICT_STYLE = {
  improved: "bg-success/12 text-success",
  regressed: "bg-destructive/12 text-destructive",
  flat: "bg-muted text-muted-foreground",
} as const;

/**
 * Says what a relative move means for that metric, so a delta never needs an arrow to be read: "+28% slower" is
 * unambiguous where a red ↘ next to "+28%" was not. Ratio metrics read as percentage points and need no word.
 */
const DELTA_MEANING: Partial<Record<string, { improved: string; regressed: string }>> = {
  p50: { improved: "faster", regressed: "slower" },
  p90: { improved: "faster", regressed: "slower" },
  usd: { improved: "cheaper", regressed: "costlier" },
  credits: { improved: "cheaper", regressed: "costlier" },
};

export interface PairedScorecardProps {
  configA: BacktestConfig;
  configB: BacktestConfig;
  scoreA: ArmScore;
  scoreB: ArmScore;
}

/**
 * The paired comparison: one row per metric, A and B side by side with a hairline bar each and B's delta, toned
 * by whether the move is good for that metric (higher precision is good, higher latency is not).
 */
export function PairedScorecard({ configA, configB, scoreA, scoreB }: PairedScorecardProps) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] table-fixed text-[13px]" aria-label="Paired scorecard">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="w-[32%] py-2.5 pr-4 pl-4 text-left align-bottom">
              <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Metric</span>
            </th>
            <ArmHeading arm="A" config={configA} />
            <ArmHeading arm="B" config={configB} />
            <th scope="col" className="w-[18%] py-2.5 pr-4 text-right align-bottom whitespace-nowrap">
              <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Δ B vs A</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {METRICS.map((metric) => {
            const a = metric.value(scoreA);
            const b = metric.value(scoreB);
            const scale = metric.ratio ? 1 : Math.max(a, b, 1e-9);
            const verdict = compareArms(a, b, metric.better);
            const delta = metric.ratio ? formatPointDelta(a, b) : formatRelativeDelta(a, b);
            const meaning = verdict === "flat" ? undefined : DELTA_MEANING[metric.id]?.[verdict];
            return (
              <tr key={metric.id} className="border-b border-border/60 last:border-0" data-metric={metric.id}>
                <th scope="row" className="py-2.5 pr-4 pl-4 text-left font-normal" title={metric.hint}>
                  <span className="block font-medium">{metric.label}</span>
                  <span className="block truncate text-[11.5px] text-muted-foreground">{metric.hint}</span>
                </th>
                <ValueCell value={metric.format(a)} ratio={a / scale} tone="a" />
                <ValueCell value={metric.format(b)} ratio={b / scale} tone="b" />
                <td className="py-2.5 pr-4 text-right whitespace-nowrap">
                  <span
                    className={cn(
                      "relative inline-flex h-5 items-center gap-1 rounded-[5px] px-1.5 font-mono text-[11.5px] whitespace-nowrap tabular-nums",
                      VERDICT_STYLE[verdict],
                    )}
                    data-testid={`delta-${metric.id}`}
                    data-verdict={verdict}
                  >
                    {delta}
                    {meaning ? <span className="font-sans">{meaning}</span> : null}
                    <span className="sr-only"> ({verdict})</span>
                  </span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ArmHeading({ arm, config }: { arm: "A" | "B"; config: BacktestConfig }) {
  return (
    <th scope="col" className="py-2.5 pr-4 text-left align-bottom font-normal" title={configSummary(config)}>
      <span className="flex items-center gap-1.5">
        <ArmBadge arm={arm} />
        <span className="truncate text-[12px] font-medium">{config.label}</span>
      </span>
    </th>
  );
}

export function ArmBadge({ arm, className }: { arm: "A" | "B"; className?: string }) {
  return (
    <span
      aria-label={`Arm ${arm}`}
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border font-mono text-[10px] leading-none font-medium",
        arm === "A" ? "border-border bg-muted text-foreground" : "border-ember/45 bg-ember-soft text-foreground",
        className,
      )}
    >
      {arm}
    </span>
  );
}

function ValueCell({ value, ratio, tone }: { value: string; ratio: number; tone: "a" | "b" }) {
  return (
    <td className="py-2.5 pr-4 whitespace-nowrap">
      <span className="inline-block w-14 align-middle font-mono text-[12.5px] tabular-nums">{value}</span>
      <span
        aria-hidden="true"
        className="relative ml-2.5 inline-block h-1 w-[calc(100%-4.125rem)] overflow-hidden rounded-full bg-muted align-middle"
      >
        {/* scaleX keeps the fill on the compositor; it grows once on mount and retargets on later updates. */}
        <motion.span
          className={cn("absolute inset-0 origin-left rounded-full", tone === "a" ? "bg-foreground/45" : "bg-ember")}
          initial={{ scaleX: 0 }}
          animate={{ scaleX: Math.min(1, Math.max(0, ratio)) }}
          transition={{ duration: 0.3, ease: EASE_OUT }}
        />
      </span>
    </td>
  );
}
