import { ExternalLink, ListTree } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { DiagnosticsSheet } from "./diagnostics-sheet";
import { FindingsInspector } from "./findings-inspector";
import {
  formatAgo,
  formatCost,
  formatDuration,
  githubPullUrl,
  isRunning,
  reviewDurationMs,
  shortSha,
  stageStates,
  TRIGGER_LABEL,
} from "./format";
import { PartCards, StageStrip } from "./pipeline-timeline";
import { CoverageMeter, ReviewStateBadge, Tag } from "./review-badges";
import type { FindingFeedback, ReviewDetail } from "./types";
import { useNow } from "./use-now";

export interface ReviewDetailPanelProps {
  detail: ReviewDetail | null | undefined;
  diagnosticsOpen: boolean;
  onDiagnosticsOpenChange: (open: boolean) => void;
  onFeedback: (findingId: string, feedback: FindingFeedback) => Promise<boolean>;
  ref?: Ref<HTMLElement>;
}

/**
 * The selected review: header and totals, the live stage strip with per-part cards, the findings inspector and the
 * diagnostics drawer. Swapping reviews is instant (it follows j/k), only live state inside it moves.
 */
export function ReviewDetailPanel({
  detail,
  diagnosticsOpen,
  onDiagnosticsOpenChange,
  onFeedback,
  ref,
}: ReviewDetailPanelProps) {
  if (detail === undefined) {
    return (
      <section
        ref={ref}
        tabIndex={-1}
        aria-label="Review detail"
        aria-busy="true"
        className="space-y-3 p-5 outline-none"
      >
        <div className="h-4 w-1/2 rounded bg-muted" />
        <div className="h-3 w-1/3 rounded bg-muted" />
        <div className="mt-6 h-24 rounded-lg bg-muted/60" />
      </section>
    );
  }
  if (detail === null) {
    return (
      <section ref={ref} tabIndex={-1} aria-label="Review detail" className="p-10 text-center outline-none">
        <p className="text-[13px] text-muted-foreground">Select a review to see its stages and findings.</p>
      </section>
    );
  }

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label="Review detail"
      className="outline-none focus-visible:shadow-[inset_2px_0_0_var(--ember)]"
    >
      <DetailBody detail={detail} onOpenDiagnostics={() => onDiagnosticsOpenChange(true)} onFeedback={onFeedback} />
      <DiagnosticsSheet detail={detail} open={diagnosticsOpen} onOpenChange={onDiagnosticsOpenChange} />
    </section>
  );
}

function DetailBody({
  detail,
  onOpenDiagnostics,
  onFeedback,
}: {
  detail: ReviewDetail;
  onOpenDiagnostics: () => void;
  onFeedback: (findingId: string, feedback: FindingFeedback) => Promise<boolean>;
}) {
  const { review, parts } = detail;
  const running = isRunning(review.status);
  const now = useNow(running);
  const critiqued = stageStates(detail).critique === "done";

  return (
    <div className="space-y-6 p-5 pb-8">
      <header className="space-y-2">
        <div className="flex items-start gap-3">
          <h2 className="min-w-0 flex-1 text-[15px] leading-snug font-semibold tracking-tight">
            <span className="mr-1.5 font-mono font-normal text-muted-foreground tabular-nums">#{review.prNumber}</span>
            {review.prTitle}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="pressable h-7 gap-1.5 px-2 text-[12px]"
              onClick={onOpenDiagnostics}
            >
              <ListTree className="size-3.5" aria-hidden="true" />
              Diagnostics
            </Button>
            <Button asChild size="sm" variant="ghost" className="pressable size-7 p-0">
              <a href={githubPullUrl(review)} target="_blank" rel="noreferrer" aria-label="Open pull request on GitHub">
                <ExternalLink className="size-3.5" aria-hidden="true" />
              </a>
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-muted-foreground">
          <span className="font-mono text-[11.5px] text-foreground/80">{review.repoFullName}</span>
          <Dot />
          <span>{review.prAuthor}</span>
          <Dot />
          <Tag>{TRIGGER_LABEL[review.trigger]}</Tag>
          <Dot />
          <span className="font-mono text-[11.5px]">{shortSha(review.headSha)}</span>
          <Dot />
          <span>{formatAgo(review.startedAt, now)}</span>
          <ReviewStateBadge review={review} className="ml-auto" />
        </div>
      </header>

      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border sm:grid-cols-4">
        <Stat label="Coverage">
          <CoverageMeter reviewed={review.filesReviewed} changed={review.filesChanged} live={running} />
        </Stat>
        <Stat label="Findings">
          <span className="font-mono text-[13px] tabular-nums">{review.findingsPosted}</span>
          <span className="ml-1 text-[11px] text-muted-foreground">posted</span>
        </Stat>
        <Stat label="Duration">
          <span className="font-mono text-[13px] tabular-nums">{formatDuration(reviewDurationMs(review, now))}</span>
        </Stat>
        <Stat label="Cost">
          <span className="font-mono text-[12px] tabular-nums">
            {formatCost(review.estimatedUsd, review.estimatedPlanCredits)}
          </span>
        </Stat>
      </dl>

      {review.error ? (
        <p
          role="alert"
          className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[12.5px] text-destructive"
        >
          {review.error}
        </p>
      ) : null}

      <Block title="Pipeline">
        <div className="space-y-4">
          <StageStrip detail={detail} />
          <PartCards parts={parts} critiqued={critiqued} />
        </div>
      </Block>

      <Block title="Findings">
        <FindingsInspector detail={detail} onFeedback={onFeedback} />
      </Block>
    </div>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="mb-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
      {children}
    </section>
  );
}

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="bg-card px-3 py-2.5">
      <dt className="text-[11px] text-muted-foreground">{label}</dt>
      <dd className={cn("mt-1 flex h-5 items-center")}>{children}</dd>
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
