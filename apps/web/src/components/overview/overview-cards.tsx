import NumberFlow from "@number-flow/react";
import { ArrowRight, ChevronRight, Lightbulb } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { LiveDot, LiveLabel, ReviewStatusGlyph } from "@/components/reviews/review-badges";
import { coverageRatio, formatAgo, formatDuration, reviewStateLabel, STATUS_LABEL } from "@/components/reviews/format";
import type { ReviewRow } from "@/components/reviews/types";
import { EASE_OUT } from "@/lib/motion";
import { formatUsd } from "@/lib/use-costs-data";
import type { OrgPulse } from "@/lib/use-overview-pulse";
import { cn } from "@/lib/utils";
import { reviewHref } from "@/lib/views";

export function OverviewCard({
  title,
  aside,
  children,
  className,
}: {
  title: string;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section aria-label={title} className={cn("overflow-hidden rounded-xl border border-border bg-card", className)}>
      <header className="flex h-10 items-center gap-2 border-b border-border px-4">
        <h2 className="text-[12px] font-medium">{title}</h2>
        {aside ? (
          <div className="ml-auto flex items-center gap-2 text-[11.5px] text-muted-foreground">{aside}</div>
        ) : null}
      </header>
      {children}
    </section>
  );
}

function CardLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      className="inline-flex items-center gap-1 rounded-sm text-[11.5px] text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      {children}
      <ArrowRight className="size-3" aria-hidden="true" />
    </a>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Needs attention
 * ----------------------------------------------------------------------------------------------------------------- */

const ATTENTION_LIMIT = 6;

function attentionMeta(review: ReviewRow): string {
  if (review.status === "failed") return review.error ? `Failed · ${review.error}` : "Failed";
  const findings = `${review.findingsPosted} ${review.findingsPosted === 1 ? "finding" : "findings"}`;
  if (review.verdict === "partial") {
    return `Partial · ${review.filesReviewed} of ${review.filesChanged} files reviewed · ${findings}`;
  }
  return `${reviewStateLabel(review)} · ${findings}`;
}

export function NeedsAttention({
  reviews,
  pendingRules,
  now,
  unknown = null,
}: {
  reviews: readonly ReviewRow[];
  pendingRules: number;
  now: number;
  /** Why an empty list says nothing yet (still loading, or the query failed). */
  unknown?: string | null;
}) {
  const shown = reviews.slice(0, ATTENTION_LIMIT);
  const total = reviews.length + pendingRules;
  return (
    <OverviewCard
      title="Needs attention"
      aside={
        <>
          {total > 0 ? <span className="font-mono tabular-nums">{total}</span> : null}
          <CardLink href="#/reviews">All reviews</CardLink>
        </>
      }
    >
      {total === 0 ? (
        <p className="px-4 py-8 text-center text-[13px] text-muted-foreground">
          {unknown ?? "Nothing needs you right now. Reviews that request changes, stop partway or fail show up here."}
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {pendingRules > 0 ? (
            <li>
              <a href="#/rules" className={ROW_CLASS}>
                <Lightbulb className="mt-0.5 size-3.5 shrink-0 text-ember" aria-hidden="true" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px]">
                    {pendingRules} rule {pendingRules === 1 ? "proposal" : "proposals"} waiting for review
                  </span>
                  <span className="block truncate text-[11.5px] text-muted-foreground">
                    Learned from feedback on your pull requests · approve or reject in Rules
                  </span>
                </span>
                <ChevronRight className={CHEVRON_CLASS} aria-hidden="true" />
              </a>
            </li>
          ) : null}
          {shown.map((review) => (
            <li key={review.id}>
              <a href={reviewHref(review.id)} className={ROW_CLASS}>
                <ReviewStatusGlyph review={review} className="mt-0.5" />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="truncate text-[13px]">{review.prTitle}</span>
                    <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {formatAgo(review.startedAt, now)}
                    </span>
                  </span>
                  <span className="flex min-w-0 gap-1.5 text-[11.5px] text-muted-foreground">
                    <span className="shrink-0 font-mono">
                      {review.repoFullName.split("/")[1] ?? review.repoFullName}#{review.prNumber}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{attentionMeta(review)}</span>
                  </span>
                </span>
                <ChevronRight className={CHEVRON_CLASS} aria-hidden="true" />
              </a>
            </li>
          ))}
          {reviews.length > shown.length ? (
            <li className="px-4 py-2 text-[11.5px] text-muted-foreground">
              {reviews.length - shown.length} more in Reviews
            </li>
          ) : null}
        </ul>
      )}
    </OverviewCard>
  );
}

const ROW_CLASS =
  "group flex items-start gap-3 px-4 py-2.5 outline-none transition-colors duration-150 hover:bg-muted/50 focus-visible:bg-muted/60";
const CHEVRON_CLASS =
  "mt-1 size-3.5 shrink-0 text-muted-foreground/50 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none";

/* -------------------------------------------------------------------------------------------------------------------
 * Live
 * ----------------------------------------------------------------------------------------------------------------- */

export function LiveCard({
  reviews,
  now,
  unknown = null,
}: {
  reviews: readonly ReviewRow[];
  now: number;
  /** As in `NeedsAttention`. */
  unknown?: string | null;
}) {
  const reduce = useReducedMotion();
  return (
    <OverviewCard
      title="Live"
      aside={
        reviews.length > 0 ? (
          <span className="inline-flex items-center gap-1.5">
            <LiveDot pulse />
            <span className="font-mono tabular-nums">{reviews.length}</span> running
          </span>
        ) : unknown ? null : (
          <span>idle</span>
        )
      }
    >
      {reviews.length === 0 && unknown ? (
        <p className="px-4 py-6 text-[12.5px] text-muted-foreground">{unknown}</p>
      ) : reviews.length === 0 ? (
        <p className="px-4 py-6 text-[12.5px] text-muted-foreground">
          No reviews running. A push to an auto-review repository or <span className="font-mono">@prunae review</span>{" "}
          starts one.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {reviews.map((review) => {
            const ratio = coverageRatio(review);
            return (
              <li key={review.id}>
                <a
                  href={reviewHref(review.id)}
                  className="block px-4 py-2.5 outline-none transition-colors duration-150 hover:bg-muted/50 focus-visible:bg-muted/60"
                >
                  <span className="flex items-baseline gap-2">
                    <span className="truncate text-[13px]">{review.prTitle}</span>
                    <span className="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                      {formatDuration(now - review.startedAt)}
                    </span>
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-muted-foreground">
                    <span className="shrink-0 font-mono">
                      {review.repoFullName.split("/")[1] ?? review.repoFullName}#{review.prNumber}
                    </span>
                    <span aria-hidden="true">·</span>
                    {review.status === "queued" ? (
                      <span>{STATUS_LABEL.queued}</span>
                    ) : (
                      <LiveLabel className="text-[11.5px]">{STATUS_LABEL[review.status]}</LiveLabel>
                    )}
                    <span className="ml-auto shrink-0 font-mono tabular-nums">
                      {review.filesReviewed}/{review.filesChanged} files
                    </span>
                  </span>
                  <span className="relative mt-2 block h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                    <motion.span
                      className="absolute inset-0 block origin-left rounded-full bg-ember"
                      initial={reduce ? false : { scaleX: 0 }}
                      animate={{ scaleX: ratio }}
                      transition={{ duration: 0.24, ease: EASE_OUT }}
                    />
                  </span>
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </OverviewCard>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Spend
 * ----------------------------------------------------------------------------------------------------------------- */

export function SpendCard({ pulse }: { pulse: OrgPulse | null }) {
  const current = pulse?.current;
  const previous = pulse?.previous;
  const week = pulse?.days.slice(-7) ?? [];
  const peak = Math.max(0.0001, ...week.map((d) => d.spendUsd));
  const change =
    current && previous && previous.spendUsd > 0 ? (current.spendUsd - previous.spendUsd) / previous.spendUsd : null;
  return (
    <OverviewCard title="Spend · 7d" aside={<CardLink href="#/costs">Costs</CardLink>}>
      <div className="space-y-3 px-4 py-3.5">
        <div className="flex items-baseline gap-2">
          <span className="font-mono text-[20px] leading-7 font-medium tabular-nums">
            {current ? (
              <NumberFlow
                value={current.spendUsd}
                format={{ style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 }}
              />
            ) : (
              <span className="text-muted-foreground">—</span>
            )}
          </span>
          {current ? (
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {current.spendCredits.toFixed(2)} cr
            </span>
          ) : null}
          {pulse?.spendPartial ? (
            <span className="ml-auto text-[11.5px] text-muted-foreground">Still totalling older calls</span>
          ) : change !== null ? (
            <span
              className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums"
              title="Against the previous 7 days"
            >
              {change >= 0 ? "+" : "−"}
              {Math.abs(Math.round(change * 100))}%
            </span>
          ) : null}
        </div>
        {week.length > 0 ? (
          <div className="flex h-9 items-end gap-1.5">
            <span className="sr-only">
              Spend per day, last 7 days: {week.map((day) => formatUsd(day.spendUsd)).join(", ")}
            </span>
            {week.map((day) => (
              <span
                key={day.start}
                // Rolling 24h slices: each bar is named after the day it ends on, so the last one reads "today".
                title={`${new Date(day.start + 86_400_000).toLocaleDateString(undefined, { weekday: "short" })} · ${formatUsd(day.spendUsd)}`}
                aria-hidden="true"
                className="relative h-full flex-1"
              >
                <motion.span
                  className="absolute inset-x-0 bottom-0 block h-full origin-bottom rounded-[2px] bg-ember/45 dark:bg-ember/55"
                  initial={{ scaleY: 0 }}
                  animate={{ scaleY: Math.max(0.04, day.spendUsd / peak) }}
                  transition={{ duration: 0.24, ease: EASE_OUT }}
                />
              </span>
            ))}
          </div>
        ) : null}
        <p className="text-[11px] text-muted-foreground">Estimated from the usage ledger of your endpoints.</p>
      </div>
    </OverviewCard>
  );
}
