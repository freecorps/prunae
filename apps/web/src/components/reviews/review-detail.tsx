import NumberFlow from "@number-flow/react";
import { ArrowLeft, ExternalLink } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { SegmentedControl } from "@/components/common/segmented-control";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DiagnosticsPanel } from "./diagnostics-panel";
import { FindingsInspector } from "./findings-inspector";
import {
  formatAgo,
  formatDuration,
  githubPullUrl,
  groupFindings,
  isRunning,
  pipelineNeedsAttention,
  reviewDurationMs,
  shortSha,
  TRIGGER_LABEL,
} from "./format";
import { PipelineTimeline } from "./pipeline-timeline";
import { CoverageMeter, ReviewStateBadge } from "./review-badges";
import type { FindingFeedback, ReviewDetail } from "./types";
import type { DetailTab } from "./format";
import { useNow } from "./use-now";

export interface ReviewDetailPanelProps {
  detail: ReviewDetail | null | undefined;
  tab: DetailTab;
  onTabChange: (tab: DetailTab) => void;
  onFeedback: (findingId: string, feedback: FindingFeedback) => Promise<boolean>;
  /** Small screens: the detail is a pane over the list, with a way back. */
  onBack?: () => void;
  ref?: Ref<HTMLElement>;
}

/**
 * The selected review: a sticky header (title, state, inline totals, tabs) over Findings · Pipeline · Diagnostics.
 * Swapping reviews is instant (it follows j/k), only live state inside it moves.
 */
export function ReviewDetailPanel({ detail, tab, onTabChange, onFeedback, onBack, ref }: ReviewDetailPanelProps) {
  if (detail === undefined) {
    return (
      <section
        ref={ref}
        tabIndex={-1}
        aria-label="Review detail"
        aria-busy="true"
        className="h-full space-y-3 overflow-y-auto px-6 py-5 outline-none"
      >
        <div className="h-4 w-1/2 rounded bg-muted" />
        <div className="h-3 w-1/3 rounded bg-muted" />
        <div className="mt-6 h-24 rounded-lg bg-muted/60" />
      </section>
    );
  }
  if (detail === null) {
    return (
      <section
        ref={ref}
        tabIndex={-1}
        aria-label="Review detail"
        className="flex h-full items-center justify-center p-10 text-center outline-none"
      >
        <p className="text-[13px] text-muted-foreground">Select a review to see its findings and pipeline.</p>
      </section>
    );
  }

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label="Review detail"
      className="h-full overflow-y-auto outline-none focus-visible:shadow-[inset_2px_0_0_var(--ember)]"
    >
      <DetailBody detail={detail} tab={tab} onTabChange={onTabChange} onFeedback={onFeedback} onBack={onBack} />
    </section>
  );
}

function DetailBody({
  detail,
  tab,
  onTabChange,
  onFeedback,
  onBack,
}: {
  detail: ReviewDetail;
  tab: DetailTab;
  onTabChange: (tab: DetailTab) => void;
  onFeedback: (findingId: string, feedback: FindingFeedback) => Promise<boolean>;
  onBack: (() => void) | undefined;
}) {
  const { review } = detail;
  const running = isRunning(review.status);
  const now = useNow(running);
  const findingCount = groupFindings(detail.findings).reduce((sum, section) => sum + section.groups.length, 0);
  const dismissed = detail.findings.filter((f) => f.status === "dismissed").length;
  const attention = pipelineNeedsAttention(detail);

  return (
    <>
      <header className="sticky top-0 z-10 border-b border-border bg-background/92 px-4 pt-4 backdrop-blur-md supports-[backdrop-filter]:bg-background/80 sm:px-6">
        <div className="flex items-start gap-3">
          {onBack ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-label="Back to reviews"
              className="pressable -ml-2 size-7 p-0"
              onClick={onBack}
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
            </Button>
          ) : null}
          <h2 className="min-w-0 flex-1 text-[15px] leading-snug font-semibold tracking-tight text-pretty">
            <span className="mr-1.5 font-mono font-normal text-muted-foreground tabular-nums">#{review.prNumber}</span>
            {review.prTitle}
          </h2>
          <Button asChild size="sm" variant="outline" className="pressable h-7 shrink-0 gap-1.5 px-2 text-[12px]">
            <a href={githubPullUrl(review)} target="_blank" rel="noreferrer" aria-label="Open pull request on GitHub">
              <span className="hidden sm:inline">GitHub</span>
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-foreground">
          <ReviewStateBadge review={review} />
          <span className="font-mono text-[11.5px] text-foreground/80">{review.repoFullName}</span>
          <Dot />
          <span>{review.prAuthor}</span>
          <Dot />
          <span>{TRIGGER_LABEL[review.trigger]}</span>
          <Dot />
          <span className="font-mono text-[11.5px]">{shortSha(review.headSha)}</span>
          <Dot />
          <span>{formatAgo(review.startedAt, now)}</span>
        </div>

        <dl className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[12px]">
          <Metric label="Coverage">
            <CoverageMeter reviewed={review.filesReviewed} changed={review.filesChanged} live={running} />
          </Metric>
          <Metric label="Findings">
            <span className="font-mono tabular-nums">{review.findingsPosted}</span>
            <span className="text-muted-foreground">posted</span>
            {dismissed > 0 ? (
              <span className="text-muted-foreground">
                · <span className="font-mono tabular-nums">{dismissed}</span> dismissed
              </span>
            ) : null}
          </Metric>
          <Metric label="Duration">
            <span className="font-mono tabular-nums">{formatDuration(reviewDurationMs(review, now))}</span>
          </Metric>
          <Metric label="Cost">
            <LiveUsd value={review.estimatedUsd} />
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {review.estimatedPlanCredits.toFixed(3)} cr
            </span>
          </Metric>
        </dl>

        <SegmentedControl
          label="Review sections"
          layoutId="review-detail-tab"
          variant="underline"
          className="mt-3 border-b-0"
          value={tab}
          onChange={onTabChange}
          options={[
            { id: "findings", label: "Findings", name: "Findings", count: findingCount },
            {
              id: "pipeline",
              name: "Pipeline",
              label: (
                <span className="inline-flex items-center gap-1.5">
                  Pipeline
                  {running ? (
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-ember" />
                  ) : attention ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 rounded-full",
                        review.status === "failed" ? "bg-destructive" : "bg-amber-500 dark:bg-amber-300",
                      )}
                    />
                  ) : null}
                </span>
              ),
            },
            { id: "diagnostics", label: "Diagnostics", name: "Diagnostics" },
          ]}
        />
      </header>

      <div className="@container px-4 py-5 sm:px-6">
        {review.error ? (
          <p
            role="alert"
            className="mb-5 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12.5px] text-destructive"
          >
            {review.error}
          </p>
        ) : null}
        {tab === "findings" ? (
          <FindingsInspector detail={detail} onFeedback={onFeedback} />
        ) : tab === "pipeline" ? (
          <PipelineTimeline detail={detail} now={now} />
        ) : (
          <DiagnosticsPanel detail={detail} />
        )}
      </div>
    </>
  );
}

const USD_FORMAT = { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 } as const;

// NumberFlow is a custom element: DOM shims used in tests (happy-dom) cannot upgrade it, so they get plain text.
const ANIMATED_NUMBERS =
  typeof navigator !== "undefined" && !navigator.userAgent.includes("HappyDOM") && import.meta.env.MODE !== "test";

/** A live cost: digits roll as the review spends (NumberFlow honours reduced motion on its own). */
function LiveUsd({ value }: { value: number }) {
  if (!ANIMATED_NUMBERS) return <span className="font-mono tabular-nums">${value.toFixed(2)}</span>;
  return <NumberFlow value={value} format={USD_FORMAT} className="font-mono tabular-nums" />;
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="flex items-center gap-1.5">{children}</dd>
    </div>
  );
}

function Dot() {
  return (
    <span aria-hidden="true" className="text-muted-foreground/50">
      ·
    </span>
  );
}
