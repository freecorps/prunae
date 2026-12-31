import { Info } from "lucide-react";
import { motion } from "motion/react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EASE_OUT } from "@/lib/motion";
import {
  allowanceGauges,
  formatCredits,
  formatPercent,
  formatResetIn,
  formatUsd,
  providerPlans,
  type AllowanceGauge,
  type DataStatus,
  type EndpointRow,
  type EndpointUsage,
} from "@/lib/use-costs-data";
import { cn } from "@/lib/utils";

/** Above this share of the allowance a gauge reads as a warning. */
const WARN_RATIO = 0.85;

export interface AllowancePanelProps {
  endpoint: EndpointRow;
  usage: EndpointUsage | undefined;
  /** The gauges stay blank until the usage is `ready`. */
  usageStatus: DataStatus;
  now: number;
}

/**
 * The provider’s allowance windows (monthly for RouterPlus, 5 hours and/or 7 days for OpenDesign),
 * estimated from Prunae's own usage ledger, next to how the plan's concurrency splits between review and chat lanes.
 */
export function AllowancePanel({ endpoint, usage, usageStatus, now }: AllowancePanelProps) {
  const gauges = allowanceGauges(endpoint, usage);
  const plan = providerPlans(endpoint.provider).find((p) => p.id === endpoint.planId);
  return (
    <section aria-label={`${endpoint.name} allowance`} className="space-y-2.5">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-[13px] font-medium">
          Allowance <span className="font-normal text-muted-foreground">· {endpoint.name}</span>
        </h2>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="ml-auto inline-flex cursor-help items-center gap-1 rounded text-[11.5px] whitespace-nowrap text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <Info className="size-3 shrink-0" aria-hidden="true" />
              {usage?.partial ? "Still totalling older calls" : "Estimated from Prunae usage ledger"}
            </button>
          </TooltipTrigger>
          <TooltipContent className="max-w-64 text-[12px]">
            Credits are summed from every call Prunae made through this endpoint (USD × the model's credit multiplier).
            Your provider may also count calls made outside Prunae.
          </TooltipContent>
        </Tooltip>
      </header>
      <div
        className={cn(
          "grid gap-px overflow-hidden rounded-xl border border-border bg-border sm:grid-cols-2",
          gauges.length > 1 && "lg:grid-cols-[1fr_1fr_1.15fr]",
        )}
      >
        {gauges.map((gauge) =>
          usageStatus === "ready" ? (
            <AllowanceMeter key={gauge.id} gauge={gauge} now={now} />
          ) : (
            <div
              key={gauge.id}
              className="bg-card px-4 py-3.5"
              data-testid={`gauge-${gauge.id}`}
              aria-busy={usageStatus === "loading"}
            >
              <h3 className="text-[12px] text-muted-foreground">{gauge.label}</h3>
              <p className="mt-1.5 font-mono text-xl tracking-tight text-muted-foreground">—</p>
              <p className="mt-1 text-[11.5px] text-muted-foreground">
                {usageStatus === "loading" ? "Loading usage…" : "Usage could not be loaded."}
              </p>
            </div>
          ),
        )}
        <LaneSlots endpoint={endpoint} planLabel={plan?.label} wide={gauges.length > 1} />
      </div>
    </section>
  );
}

export function AllowanceMeter({ gauge, now }: { gauge: AllowanceGauge; now: number }) {
  const warn = gauge.ratio >= WARN_RATIO;
  const formatAmount = gauge.id === "monthly" ? formatUsd : formatCredits;
  const valueText = `${formatAmount(gauge.usedCredits)} of ${formatAmount(gauge.limitCredits)} (${formatPercent(gauge.ratio)})`;
  return (
    <div className="bg-card px-4 py-3.5" data-testid={`gauge-${gauge.id}`}>
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-[12px] text-muted-foreground">{gauge.label}</h3>
        <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
          {gauge.resetsAt !== undefined ? formatResetIn(gauge.resetsAt, now) : gauge.windowLabel}
        </span>
      </div>
      <div className="mt-1.5 flex items-baseline gap-2">
        <span className={cn("font-mono text-xl tracking-tight tabular-nums", warn && "text-destructive")}>
          {formatPercent(gauge.ratio)}
        </span>
        <span className="font-mono text-[12px] text-muted-foreground tabular-nums">
          {formatAmount(gauge.usedCredits)} / {formatAmount(gauge.limitCredits)}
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
      <div aria-hidden="true" className="relative mt-2.5 h-1 overflow-hidden rounded-full bg-muted">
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
          {gauge.id === "monthly" ? null : `${formatUsd(gauge.usd)} · `}
          {gauge.calls.toLocaleString("en-US")} calls
        </span>
        {gauge.resetsAt !== undefined ? (
          <span className="font-sans whitespace-nowrap">· {gauge.windowLabel}</span>
        ) : null}
      </p>
    </div>
  );
}

/** One square per concurrency slot: review lanes in neutral, the chat headroom outlined in ember. */
function LaneSlots({
  endpoint,
  planLabel,
  wide,
}: {
  endpoint: EndpointRow;
  planLabel: string | undefined;
  wide: boolean;
}) {
  const { review, chat } = endpoint.lanes;
  const headroom = chat - review;
  const showPips = chat <= 64;
  return (
    <div className={cn("flex flex-col bg-card px-4 py-3.5", wide && "sm:col-span-2 lg:col-span-1")}>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[12px] text-muted-foreground">Concurrency</h3>
        {planLabel ? (
          <span className="rounded border border-ember/35 bg-ember-soft px-1.5 font-mono text-[11px] leading-[18px] text-ember">
            {planLabel} plan
          </span>
        ) : null}
      </div>
      <div className="mt-1.5 flex items-baseline gap-2">
        <span className="font-mono text-xl tracking-tight tabular-nums">{chat}</span>
        <span className="font-mono text-[12px] text-muted-foreground">slots</span>
      </div>
      {showPips ? (
        <span aria-hidden="true" className="mt-2.5 flex max-w-full gap-[3px]">
          {Array.from({ length: chat }, (_, i) => (
            <span
              key={i}
              className={cn(
                "h-2.5 max-w-2 min-w-[3px] flex-1 rounded-[2px]",
                i < review ? "bg-foreground/30" : "border border-ember bg-ember-soft",
              )}
            />
          ))}
        </span>
      ) : null}
      <p className="mt-auto flex flex-wrap gap-x-3 pt-2 font-mono text-[11px] tabular-nums" data-testid="lane-summary">
        <span>
          <span className="text-foreground">{review}</span> <span className="text-muted-foreground">review</span>
        </span>
        <span>
          <span className="text-ember">{headroom}</span>{" "}
          <span className="text-muted-foreground">reserved for chat</span>
        </span>
      </p>
    </div>
  );
}
