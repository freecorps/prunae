import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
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
  improved: "text-success",
  regressed: "text-destructive",
  flat: "text-muted-foreground",
} as const;

const VERDICT_ICON = { improved: ArrowUpRight, regressed: ArrowDownRight, flat: Minus } as const;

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
      <table className="w-full min-w-[560px] text-[13px]" aria-label="Paired scorecard">
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className="w-[24%] py-2.5 pr-4 pl-4 text-left align-bottom">
              <span className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Metric</span>
            </th>
            <ArmHeading arm="A" config={configA} />
            <ArmHeading arm="B" config={configB} />
            <th scope="col" className="w-[16%] py-2.5 pr-4 text-right align-bottom whitespace-nowrap">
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
            const Icon = VERDICT_ICON[verdict];
            const delta = metric.ratio ? formatPointDelta(a, b) : formatRelativeDelta(a, b);
            return (
              <tr key={metric.id} className="border-b border-border/60 last:border-0" data-metric={metric.id}>
                <th scope="row" className="py-2 pr-4 pl-4 text-left font-normal">
                  <span className="block">{metric.label}</span>
                  <span className="block text-[11px] text-muted-foreground">{metric.hint}</span>
                </th>
                <ValueCell value={metric.format(a)} ratio={a / scale} tone="a" />
                <ValueCell value={metric.format(b)} ratio={b / scale} tone="b" />
                <td className="py-2 pr-4 text-right whitespace-nowrap">
                  <span
                    className={cn(
                      "inline-flex items-center gap-0.5 font-mono text-[12px] whitespace-nowrap tabular-nums",
                      VERDICT_STYLE[verdict],
                    )}
                    data-testid={`delta-${metric.id}`}
                    data-verdict={verdict}
                  >
                    <Icon className="size-3 shrink-0" aria-hidden="true" />
                    {delta}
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
    <th scope="col" className="w-[30%] py-2.5 pr-4 text-left align-bottom font-normal">
      <span className="flex items-center gap-1.5">
        <ArmBadge arm={arm} />
        <span className="truncate text-[12.5px] font-medium">{config.label}</span>
      </span>
      <span className="mt-0.5 block truncate font-mono text-[11px] text-muted-foreground" title={configSummary(config)}>
        {configSummary(config)}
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
    <td className="py-2 pr-4">
      <span className="block font-mono text-[13px] tabular-nums">{value}</span>
      <span aria-hidden="true" className="relative mt-1 block h-1 overflow-hidden rounded-full bg-muted">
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
