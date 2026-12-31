import NumberFlow from "@number-flow/react";
import { motion } from "motion/react";
import type { ReactNode } from "react";
import { EASE_OUT } from "@/lib/motion";
import type { AllowanceGauge } from "@/lib/use-costs-data";
import { formatResetIn, formatUsd } from "@/lib/use-costs-data";
import type { OrgPulse } from "@/lib/use-overview-pulse";
import { cn } from "@/lib/utils";
import { Sparkline } from "./sparkline";

type Tone = "good" | "bad" | "neutral";

/** `+18%` against the previous window, coloured by whether the change is good for this metric. */
function Delta({ children, tone, title }: { children: ReactNode; tone: Tone; title: string }) {
  return (
    <span
      title={title}
      className={cn(
        "font-mono text-[11px] tabular-nums",
        tone === "good" && "text-success",
        tone === "bad" && "text-destructive",
        tone === "neutral" && "text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

function pctChange(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return (current - previous) / previous;
}

function signed(value: number, digits = 0): string {
  const rounded = Number(value.toFixed(digits));
  return `${rounded > 0 ? "+" : rounded < 0 ? "−" : "±"}${Math.abs(rounded).toFixed(digits)}`;
}

function Cell({
  label,
  value,
  delta,
  foot,
  className,
}: {
  label: string;
  value: ReactNode;
  delta?: ReactNode;
  foot: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-2 p-4", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="truncate text-[12px] text-muted-foreground">{label}</h3>
        {delta}
      </div>
      <div className="font-mono text-[22px] leading-7 font-medium tracking-tight tabular-nums">{value}</div>
      <div className="mt-auto min-h-7">{foot}</div>
    </div>
  );
}

function Duration({ ms }: { ms: number }) {
  const total = Math.round(ms / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return <NumberFlow value={seconds} suffix="s" />;
  return (
    <>
      <NumberFlow value={minutes} suffix="m" />{" "}
      <NumberFlow value={seconds} suffix="s" format={{ minimumIntegerDigits: 2 }} />
    </>
  );
}

const Muted = ({ children }: { children: ReactNode }) => <span className="text-muted-foreground">{children}</span>;

/**
 * Four KPIs over the last 7 days, each against the 7 before: reviews, helpful votes, median duration, and the 5-hour
 * allowance. One hairline-divided strip; values tween with NumberFlow (which honours reduced motion).
 */
export function KpiStrip({
  pulse,
  allowance,
  allowanceKnown = true,
  now,
  loading,
}: {
  pulse: OrgPulse | null;
  allowance: AllowanceGauge | undefined;
  /** False while the endpoints or their usage are not loaded. */
  allowanceKnown?: boolean;
  now: number;
  loading: boolean;
}) {
  const current = pulse?.current;
  const previous = pulse?.previous;
  const days = pulse?.days ?? [];
  const split = Math.max(0, days.length - 7);
  const reviewsChange = current && previous ? pctChange(current.reviews, previous.reviews) : null;
  const precisionChange =
    !pulse?.feedbackPartial && current?.precision != null && previous?.precision != null
      ? (current.precision - previous.precision) * 100
      : null;
  const durationChange =
    current?.medianDurationMs != null && previous?.medianDurationMs
      ? pctChange(current.medianDurationMs, previous.medianDurationMs)
      : null;
  const rated = current ? current.accepted + current.rejected : 0;
  const placeholder = <Muted>{loading ? "…" : "—"}</Muted>;

  return (
    <section
      aria-label="Last 7 days"
      className="grid grid-cols-2 overflow-hidden rounded-xl border border-border bg-card lg:grid-cols-4 [&>*]:border-border max-lg:[&>*:nth-child(-n+2)]:border-b max-lg:[&>*:nth-child(odd)]:border-r lg:[&>*:not(:last-child)]:border-r"
    >
      <Cell
        label="Reviews · 7d"
        value={current ? <NumberFlow value={current.reviews} /> : placeholder}
        delta={
          reviewsChange !== null ? (
            <Delta tone="neutral" title="Against the previous 7 days">
              {signed(reviewsChange * 100)}%
            </Delta>
          ) : null
        }
        foot={
          <>
            <Sparkline values={days.map((d) => d.reviews)} split={split} label="Reviews per day, last 14 days" />
            {current && !pulse?.feedbackPartial && (
              <p className="text-[11.5px] text-muted-foreground tabular-nums">
                {current.pullRequests
                  ? current.coveredPullRequests + "/" + current.pullRequests + " PRs with files reviewed"
                  : "No PRs in this window"}
              </p>
            )}
          </>
        }
      />
      <Cell
        label="Helpful votes"
        value={
          !pulse?.feedbackPartial && current?.precision != null ? (
            <NumberFlow value={current.precision} format={{ style: "percent", maximumFractionDigits: 0 }} />
          ) : (
            placeholder
          )
        }
        delta={
          precisionChange !== null ? (
            <Delta
              tone={Math.abs(precisionChange) < 0.5 ? "neutral" : precisionChange > 0 ? "good" : "bad"}
              title="Percentage points against the previous 7 days"
            >
              {signed(precisionChange)} pt
            </Delta>
          ) : null
        }
        foot={
          <div className="text-[11.5px] leading-snug text-muted-foreground tabular-nums">
            {pulse?.feedbackPartial ? (
              "Incomplete history"
            ) : current ? (
              <>
                <p>
                  {rated ? current.accepted + "/" + rated + " helpful" : "No votes yet"}
                  {current.posted > 0 &&
                    " \u00b7 " + rated + "/" + current.posted + " rated (" + (current.posted - rated) + " unrated)"}
                </p>
                <p>
                  {current.posted ? current.fixed + "/" + current.posted + " verified fixed" : "No findings posted"}
                </p>
              </>
            ) : null}
          </div>
        }
      />
      <Cell
        label="Median duration"
        value={current?.medianDurationMs != null ? <Duration ms={current.medianDurationMs} /> : placeholder}
        delta={
          durationChange !== null ? (
            <Delta
              tone={Math.abs(durationChange) < 0.02 ? "neutral" : durationChange < 0 ? "good" : "bad"}
              title="Against the previous 7 days (shorter is better)"
            >
              {signed(durationChange * 100)}%
            </Delta>
          ) : null
        }
        foot={
          <Sparkline
            values={days.map((d) => d.medianDurationMs)}
            split={split}
            label="Median review duration per day, last 14 days"
          />
        }
      />
      <Cell
        label={`Allowance · ${allowance?.id === "monthly" ? "month" : allowance?.id === "fiveHour" ? "5h" : "7d"}`}
        value={
          allowance ? (
            <NumberFlow value={allowance.ratio} format={{ style: "percent", maximumFractionDigits: 0 }} />
          ) : (
            placeholder
          )
        }
        foot={
          allowance ? (
            <div className="flex h-7 flex-col justify-center gap-1.5">
              <div className="relative h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                <motion.div
                  className={cn(
                    "absolute inset-0 origin-left rounded-full",
                    allowance.ratio >= 0.9 ? "bg-destructive" : "bg-ember",
                  )}
                  initial={{ scaleX: 0 }}
                  animate={{ scaleX: allowance.ratio }}
                  transition={{ duration: 0.24, ease: EASE_OUT }}
                />
              </div>
              <p className="flex justify-between gap-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                <span>
                  {allowance.id === "monthly"
                    ? `${formatUsd(allowance.usedCredits)} / ${formatUsd(allowance.limitCredits)}`
                    : `${allowance.usedCredits.toFixed(1)} / ${allowance.limitCredits} cr`}
                </span>
                <span className="truncate">
                  {allowance.resetsAt !== undefined ? formatResetIn(allowance.resetsAt, now) : "rolling"}
                </span>
              </p>
            </div>
          ) : (
            <p className="text-[11.5px] leading-snug text-muted-foreground">
              {allowanceKnown ? "Only plan endpoints have an allowance." : "Usage not loaded."}
            </p>
          )
        }
      />
    </section>
  );
}
