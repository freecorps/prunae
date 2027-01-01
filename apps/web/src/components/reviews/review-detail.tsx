import NumberFlow from "@number-flow/react";
import { ArrowLeft, ExternalLink, Files, Timer, Coins, MessageSquare, GitPullRequest } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { SegmentedControl } from "@/components/common/segmented-control";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { IntentSummary } from "./intent-summary";
import { ReviewPackageAlerts } from "./package-alerts";
import { RegressionSummary } from "./regression-summary";
import { RepeatSummary } from "./repeat-summary";
import { CiSummary } from "./ci-summary";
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
  reviewStateLabel,
  shortSha,
  TRIGGER_LABEL,
} from "./format";
import { PipelineTimeline } from "./pipeline-timeline";
import { ReviewStatusGlyph } from "./review-badges";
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
  /** Shown when there is no review to open. */
  emptyLabel?: string;
  ref?: Ref<HTMLElement>;
}

/**
 * The selected review: a scrollable summary and sticky tabs over Findings · Pipeline · Diagnostics.
 * Swapping reviews is instant (it follows j/k), only live state inside it moves.
 */
export function ReviewDetailPanel({
  detail,
  tab,
  onTabChange,
  onFeedback,
  onBack,
  emptyLabel = "Select a review to see its findings and pipeline.",
  ref,
}: ReviewDetailPanelProps) {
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
        className="flex h-full flex-col items-center justify-center gap-3 p-10 text-center outline-none"
      >
        <p className="text-[13px] text-muted-foreground">{emptyLabel}</p>
        {onBack ? (
          <Button size="sm" variant="outline" onClick={onBack}>
            Back to reviews
          </Button>
        ) : null}
      </section>
    );
  }

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label="Review detail"
      className="@container relative h-full overflow-y-auto outline-none focus-visible:shadow-[inset_2px_0_0_var(--ember)]"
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
  const findingCount = groupFindings(detail.findings.filter((f) => f.status !== "dismissed")).reduce(
    (sum, section) => sum + section.groups.length,
    0,
  );
  const clean = review.status === "completed" && review.verdict === "approve";
  const removals = detail.packages ? detail.packages.breaks.length + detail.packages.more : 0;
  // Green says "go ahead": only for an approval on GitHub that takes nothing away from other repositories.
  const approved = clean && !review.approvalWithheld && removals === 0;
  const attention = pipelineNeedsAttention(detail);

  return (
    <>
      <header className="px-4 pt-4 @2xl:px-10 @2xl:pt-7">
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {onBack ? (
            <Button size="sm" variant="ghost" aria-label="Back to reviews" className="-ml-2 h-10" onClick={onBack}>
              <ArrowLeft aria-hidden="true" />
              Reviews
            </Button>
          ) : null}
          <div className={cn("flex min-w-0 items-center gap-2", onBack && "order-last w-full")}>
            <GitPullRequest className="size-4 shrink-0" aria-hidden="true" />
            <span className="wrap-anywhere">{review.repoFullName}</span>
            <span className="font-mono text-xs">#{review.prNumber}</span>
          </div>
          <Button asChild size="sm" variant="outline" className="pressable ml-auto shrink-0">
            <a href={githubPullUrl(review)} target="_blank" rel="noreferrer" aria-label="Open pull request on GitHub">
              GitHub <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </Button>
        </div>
        <h2 className="mt-4 text-[22px] leading-tight font-semibold tracking-tight text-pretty wrap-anywhere @2xl:text-[28px]">
          {review.prTitle}
        </h2>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground wrap-anywhere">
          <span>{review.prAuthor}</span>
          <Dot />
          <span>{TRIGGER_LABEL[review.trigger]}</span>
          <Dot />
          <span className="font-mono text-[11.5px]">{shortSha(review.headSha)}</span>
          <Dot />
          <span>{formatAgo(review.startedAt, now)}</span>
        </div>

        <div
          className={cn(
            "my-5 flex items-center gap-3 rounded-xl border bg-muted/30 p-4",
            approved && "border-success/25 bg-success/10",
            clean && removals > 0 && "border-amber-500/30 bg-amber-500/5",
            running && "border-ember/25 bg-ember-soft",
            review.status === "failed" && "border-destructive/30 bg-destructive/5",
          )}
        >
          <ReviewStatusGlyph review={review} srLabel={false} className="size-6" />
          <div>
            <p className={cn("text-base font-semibold", approved && "text-success")}>{reviewStateLabel(review)}</p>
            <p className="text-[13px] text-muted-foreground">
              {review.filesReviewed} of {review.filesChanged} files reviewed.
              {clean ? (review.approvalWithheld ? " Not approved on GitHub." : " No changes requested.") : null}
            </p>
            {removals > 0 ? (
              <p className="text-[13px] text-amber-700 dark:text-amber-300">
                {removals === 1 ? "1 removal" : `${removals} removals`} may break other repositories. See the impact
                below.
              </p>
            ) : null}
          </div>
        </div>
        <ReviewPackageAlerts detail={detail} />
        <RegressionSummary regressions={detail.regressions} repo={review.repoFullName} sha={review.headSha} />
        <RepeatSummary repeats={detail.repeats} repo={review.repoFullName} sha={review.headSha} />
        <IntentSummary rows={detail.intent} repo={review.repoFullName} sha={review.headSha} />
        <CiSummary ci={detail.ci} repo={review.repoFullName} />
        <dl className="mb-5 grid grid-cols-2 gap-y-4 @2xl:grid-cols-4">
          <Metric icon={<Files />} label="Files reviewed">
            {review.filesReviewed}/{review.filesChanged}
          </Metric>
          <Metric icon={<MessageSquare />} label="Comments posted">
            {review.findingsPosted}
          </Metric>
          <Metric icon={<Timer />} label="Duration">
            {formatDuration(reviewDurationMs(review, now))}
          </Metric>
          <Metric icon={<Coins />} label="Cost">
            <LiveUsd value={review.estimatedUsd} />
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {review.estimatedPlanCredits.toFixed(3)} cr
            </span>
          </Metric>
        </dl>
      </header>
      <div className="sticky top-0 z-10 overflow-x-auto border-b bg-background px-4 @2xl:px-10">
        <SegmentedControl
          label="Review sections"
          layoutId="review-detail-tab"
          variant="underline"
          className="min-w-max gap-3 border-b-0 @lg:gap-6"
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
      </div>

      <div className="px-4 py-5 @2xl:px-10">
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

function Metric({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 even:border-l even:pl-3 @2xl:not-first:border-l @2xl:not-first:pl-5">
      <dt className="flex items-center gap-1.5 text-xs text-muted-foreground [&_svg]:size-4">
        {icon}
        {label}
      </dt>
      <dd className="mt-1 flex flex-wrap items-center gap-x-2 font-mono text-base tabular-nums wrap-anywhere">
        {children}
      </dd>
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
