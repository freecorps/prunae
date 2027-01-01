import { useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { cn } from "@/lib/utils";
import { isRunning, reviewGlyphKind, reviewStateLabel, STATUS_LABEL, type ReviewState } from "./format";
import type { CritiqueGrade, ReviewRow, Severity } from "./types";

/* -------------------------------------------------------------------------------------------------------------------
 * Live text and dot
 * ----------------------------------------------------------------------------------------------------------------- */

/**
 * A running stage's label. AI Elements' `Shimmer` sweeps across it while work is in flight; with reduced motion
 * the label stays still (the ember dot beside it already says "live").
 */
export function LiveLabel({ children, className }: { children: string; className?: string }) {
  const reduce = useReducedMotion();
  if (reduce) return <span className={cn("text-foreground", className)}>{children}</span>;
  return (
    <Shimmer as="span" duration={1.6} spread={1.5} className={className}>
      {children}
    </Shimmer>
  );
}

/**
 * Ember dot for anything live. Only one per surface pulses (`pulse`: the active stage, the view's source
 * indicator); the rest stay still and let the label's shimmer carry it. `animate-ping` is transform + opacity only,
 * and stops under reduced motion.
 */
export function LiveDot({ className, pulse = false }: { className?: string; pulse?: boolean }) {
  return (
    <span aria-hidden="true" className={cn("relative inline-flex size-1.5 shrink-0", className)}>
      {pulse ? (
        <span className="absolute inset-0 rounded-full bg-ember/60 animate-ping [animation-duration:1.6s] motion-reduce:animate-none" />
      ) : null}
      <span className="relative inline-flex size-1.5 rounded-full bg-ember" />
    </span>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Review status / verdict
 * ----------------------------------------------------------------------------------------------------------------- */

function Chip({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-md border border-border px-1.5 text-[11px] font-medium whitespace-nowrap",
        className,
      )}
    >
      {children}
    </span>
  );
}

const VERDICT_TONE: Record<NonNullable<ReviewRow["verdict"]>, string> = {
  approve: "bg-success",
  comment: "bg-muted-foreground/60",
  request_changes: "bg-destructive",
  partial: "bg-amber-500",
};

/** Live stage while running (`reviewing`, `critiquing`…), the verdict once published, or the terminal state. */
export function ReviewStateBadge({ review, className }: { review: ReviewState; className?: string }) {
  if (isRunning(review.status)) {
    return (
      <Chip className={cn("border-ember/30 bg-ember-soft", className)} title="Running">
        <LiveDot />
        <LiveLabel className="text-[11px] font-medium">{STATUS_LABEL[review.status]}</LiveLabel>
      </Chip>
    );
  }
  if (review.verdict) {
    const tone = VERDICT_TONE[reviewGlyphKind(review) === "clean" ? "comment" : review.verdict];
    return (
      <Chip className={className}>
        <span aria-hidden="true" className={cn("size-1.5 rounded-full", tone)} />
        {reviewStateLabel(review)}
      </Chip>
    );
  }
  return (
    <Chip className={cn(review.status === "failed" ? "text-destructive" : "text-muted-foreground", className)}>
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full",
          review.status === "failed" ? "bg-destructive" : "bg-muted-foreground/50",
        )}
      />
      {STATUS_LABEL[review.status]}
    </Chip>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Findings
 * ----------------------------------------------------------------------------------------------------------------- */

const SEVERITY_TONE: Record<Severity, string> = {
  critical: "bg-destructive",
  high: "bg-orange-500",
  medium: "bg-amber-400",
  low: "bg-sky-500/80",
  info: "bg-muted-foreground/50",
};

export function SeverityMark({ severity, className }: { severity: Severity; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-severity={severity}
      className={cn("inline-block size-2 shrink-0 rounded-[2px]", SEVERITY_TONE[severity], className)}
    />
  );
}

const GRADE_STYLE: Record<CritiqueGrade, string> = {
  proven: "border-success/40 text-success",
  likely: "text-muted-foreground",
  unverified: "border-dashed text-muted-foreground",
  dismissed: "text-muted-foreground line-through",
};

/** Verifier grade: `proven` (confirmed against code), `likely`, `unverified` (undetermined), `dismissed` (refuted). */
export function GradeBadge({ grade }: { grade: CritiqueGrade }) {
  return (
    <Chip className={cn("h-5 px-1.5 font-mono text-[11px] font-normal", GRADE_STYLE[grade])} title="Verifier grade">
      {grade}
    </Chip>
  );
}

/** Small mono tag (`hedged`, `degraded`, triggers). */
export function Tag({
  children,
  tone = "muted",
  title,
}: {
  children: ReactNode;
  tone?: "muted" | "ember" | "warn";
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex h-[18px] shrink-0 items-center rounded border px-1.5 font-mono text-[11px] leading-none whitespace-nowrap",
        tone === "muted" && "border-border text-muted-foreground",
        tone === "ember" && "border-ember/35 bg-ember-soft text-foreground",
        tone === "warn" && "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
      )}
    >
      {children}
    </span>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Meters
 * ----------------------------------------------------------------------------------------------------------------- */

/**
 * `filesReviewed / filesChanged`. The fill is a `scaleX` transform (compositor-only), retargeted by a CSS transition
 * as live parts finish, so a mid-flight update never restarts it.
 */
export function CoverageMeter({
  reviewed,
  changed,
  live = false,
  className,
}: {
  reviewed: number;
  changed: number;
  live?: boolean;
  className?: string;
}) {
  const ratio = changed > 0 ? Math.min(1, reviewed / changed) : 0;
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <span aria-hidden="true" className="relative h-1 w-12 overflow-hidden rounded-full bg-muted">
        <span
          className={cn(
            "absolute inset-0 origin-left rounded-full transition-transform duration-300 ease-[var(--ease-out-strong)] motion-reduce:transition-none",
            live ? "bg-ember" : "bg-foreground/70",
          )}
          style={{ transform: `scaleX(${ratio})` }}
        />
      </span>
      <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
        {reviewed}/{changed}
        <span className="sr-only"> files reviewed</span>
      </span>
    </span>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * Status glyph
 * ----------------------------------------------------------------------------------------------------------------- */

/**
 * A 14px status glyph: shape and colour both carry the state (readable without colour), so list rows need no
 * bordered badge. The running glyph's arc turns slowly; it stops under reduced motion.
 */
export function ReviewStatusGlyph({
  review,
  className,
  srLabel = true,
}: {
  review: ReviewState;
  className?: string;
  /** Pass `false` when the state is already written next to the glyph, so screen readers don't hear it twice. */
  srLabel?: boolean;
}) {
  const kind = reviewGlyphKind(review);
  const label = reviewStateLabel(review);
  return (
    <span title={label} data-kind={kind} className={cn("inline-flex size-3.5 shrink-0", className)}>
      {srLabel ? <span className="sr-only">{label}</span> : null}
      <svg viewBox="0 0 16 16" aria-hidden="true" className="size-full">
        {kind === "approved" ? (
          <>
            <circle cx="8" cy="8" r="7" className="fill-success" />
            <path
              d="m5 8.2 2 2 4-4.4"
              fill="none"
              className="stroke-background"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        ) : kind === "clean" ? (
          <>
            <circle cx="8" cy="8" r="6.3" fill="none" className="stroke-muted-foreground" strokeWidth="1.4" />
            <path
              d="m5.3 8.2 1.8 1.8 3.6-4"
              fill="none"
              className="stroke-muted-foreground"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </>
        ) : kind === "changes" ? (
          <>
            <circle cx="8" cy="8" r="7" className="fill-destructive" />
            <path d="M8 4.5v4.2M8 11v.3" className="stroke-background" strokeWidth="1.8" strokeLinecap="round" />
          </>
        ) : kind === "partial" ? (
          <>
            <circle
              cx="8"
              cy="8"
              r="6.3"
              fill="none"
              className="stroke-amber-500 dark:stroke-amber-300"
              strokeWidth="1.4"
            />
            <path d="M8 3.5a4.5 4.5 0 0 1 0 9z" className="fill-amber-500 dark:fill-amber-300" />
          </>
        ) : kind === "failed" ? (
          <>
            <circle cx="8" cy="8" r="7" className="fill-destructive/15 stroke-destructive" strokeWidth="1.2" />
            <path
              d="m5.6 5.6 4.8 4.8m0-4.8-4.8 4.8"
              className="stroke-destructive"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </>
        ) : kind === "canceled" || kind === "queued" ? (
          <circle
            cx="8"
            cy="8"
            r="6.3"
            fill="none"
            className="stroke-muted-foreground/70"
            strokeWidth="1.4"
            strokeDasharray="2.2 2"
          />
        ) : kind === "running" ? (
          <>
            <circle cx="8" cy="8" r="6.3" fill="none" className="stroke-ember/35" strokeWidth="1.4" />
            <g className="origin-center animate-spin [animation-duration:2.4s] motion-reduce:animate-none">
              <path
                d="M8 1.7a6.3 6.3 0 0 1 6.3 6.3"
                fill="none"
                className="stroke-ember"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </g>
            <circle cx="8" cy="8" r="2" className="fill-ember" />
          </>
        ) : (
          <>
            <circle cx="8" cy="8" r="6.3" fill="none" className="stroke-muted-foreground" strokeWidth="1.4" />
            <circle cx="8" cy="8" r="2" className="fill-muted-foreground" />
          </>
        )}
      </svg>
    </span>
  );
}
