import { Gauge, Info } from "lucide-react";
import { motion } from "motion/react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EASE_OUT } from "@/lib/motion";
import {
  allowanceGauges,
  formatCredits,
  formatPercent,
  formatResetIn,
  formatUsd,
  planPreset,
  type AllowanceGauge,
  type EndpointRow,
  type EndpointUsage,
} from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";

/** Above this share of the allowance a gauge reads as a warning. */
const WARN_RATIO = 0.85;

export interface AllowancePanelProps {
  endpoint: EndpointRow;
  usage: EndpointUsage | undefined;
  now: number;
}

/**
 * OpenDesign Cloud allowance for one endpoint: the rolling 5-hour window and the plan-aligned 7-day cycle, both
 * estimated from Prunae's own usage ledger, next to how the plan's concurrency splits between review and chat lanes.
 */
export function AllowancePanel({ endpoint, usage, now }: AllowancePanelProps) {
  const gauges = allowanceGauges(endpoint, usage);
  const plan = planPreset(endpoint.planId);
  return (
    <section
      aria-label={`${endpoint.name} allowance`}
      className="overflow-hidden rounded-xl border border-border bg-card"
    >
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-3">
        <Gauge className="size-3.5 text-muted-foreground" aria-hidden="true" />
        <h2 className="text-[13px] font-medium">{endpoint.name}</h2>
        {plan ? (
          <span className="rounded border border-ember/35 bg-ember-soft px-1.5 font-mono text-[10.5px] leading-[18px]">
            {plan.label} plan
          </span>
        ) : null}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="ml-auto inline-flex cursor-help items-center gap-1 rounded text-[11.5px] whitespace-nowrap text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <Info className="size-3 shrink-0" aria-hidden="true" />
              Estimated from Prunae usage ledger
            </button>
          </TooltipTrigger>
          <TooltipContent className="max-w-64 text-[12px]">
            Credits are summed from every call Prunae made through this endpoint (USD × the model's credit multiplier).
            Plan limits are estimates: OpenDesign Cloud may count calls made outside Prunae.
          </TooltipContent>
        </Tooltip>
      </header>
      <div className="grid gap-px bg-border sm:grid-cols-2">
        {gauges.map((gauge) => (
          <AllowanceMeter key={gauge.id} gauge={gauge} now={now} />
        ))}
      </div>
      <LaneSlots endpoint={endpoint} />
    </section>
  );
}

export function AllowanceMeter({ gauge, now }: { gauge: AllowanceGauge; now: number }) {
  const warn = gauge.ratio >= WARN_RATIO;
  const valueText = `${formatCredits(gauge.usedCredits)} of ${formatCredits(gauge.limitCredits)} (${formatPercent(gauge.ratio)})`;
  return (
    <div className="bg-card px-4 py-3.5" data-testid={`gauge-${gauge.id}`}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[12px] text-muted-foreground">{gauge.label}</h3>
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
          {gauge.resetsAt !== undefined ? formatResetIn(gauge.resetsAt, now) : gauge.windowLabel}
        </span>
      </div>
      <div className="mt-1.5 flex items-baseline gap-2">
        <span className="font-mono text-xl tracking-tight tabular-nums">{formatPercent(gauge.ratio)}</span>
        <span className="font-mono text-[12px] text-muted-foreground tabular-nums">
          {formatCredits(gauge.usedCredits)} / {formatCredits(gauge.limitCredits)}
        </span>
      </div>
      {/* The native meter carries the value for assistive tech; the bar below is its visual twin. */}
      <meter
        className="sr-only"
        aria-label={`${gauge.label} allowance`}
        aria-valuetext={valueText}
        min={0}
        max={gauge.limitCredits}
        value={gauge.usedCredits}
        high={gauge.limitCredits * WARN_RATIO}
      />
      <div aria-hidden="true" className="relative mt-2.5 h-1.5 overflow-hidden rounded-full bg-muted">
        {/* scaleX, not width: the fill stays on the compositor. Enters from 0 once; later updates retarget. */}
        <motion.div
          className={cn("absolute inset-0 origin-left rounded-full", warn ? "bg-destructive" : "bg-ember")}
          initial={{ scaleX: 0 }}
          animate={{ scaleX: gauge.ratio }}
          transition={{ duration: 0.45, ease: EASE_OUT }}
        />
      </div>
      <p className="mt-2 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
        <span className="whitespace-nowrap">
          {formatUsd(gauge.usd)} · {gauge.calls.toLocaleString("en-US")} calls
        </span>
        {gauge.resetsAt !== undefined ? (
          <span className="font-sans whitespace-nowrap">· {gauge.windowLabel}</span>
        ) : null}
      </p>
    </div>
  );
}

/** Pips for every concurrency slot: review lanes in neutral, the chat headroom outlined in ember. */
function LaneSlots({ endpoint }: { endpoint: EndpointRow }) {
  const { review, chat } = endpoint.lanes;
  const headroom = chat - review;
  const showPips = chat <= 64;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border px-4 py-3">
      <span className="text-[12px] text-muted-foreground">Concurrency</span>
      {showPips ? (
        <span aria-hidden="true" className="flex flex-wrap gap-[3px]">
          {Array.from({ length: chat }, (_, i) => (
            <span
              key={i}
              className={cn(
                "size-1.5 rounded-[2px]",
                i < review ? "bg-foreground/35" : "border border-ember bg-ember-soft",
              )}
            />
          ))}
        </span>
      ) : null}
      <span className="ml-auto flex items-center gap-3 font-mono text-[11.5px] tabular-nums" data-testid="lane-summary">
        <span>
          <span className="text-foreground">{review}</span> <span className="text-muted-foreground">review</span>
        </span>
        <span>
          <span className="text-ember">{headroom}</span>{" "}
          <span className="text-muted-foreground">reserved for chat</span>
        </span>
      </span>
    </div>
  );
}
