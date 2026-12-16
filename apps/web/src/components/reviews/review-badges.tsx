import { useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { cn } from "@/lib/utils";
import { isRunning, STATUS_LABEL, VERDICT_LABEL } from "./format";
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
export function ReviewStateBadge({
  review,
  className,
}: {
  review: Pick<ReviewRow, "status" | "verdict">;
  className?: string;
}) {
  if (isRunning(review.status)) {
    return (
      <Chip className={cn("border-ember/30 bg-ember-soft", className)} title="Running">
        <LiveDot />
        <LiveLabel className="text-[11px] font-medium">{STATUS_LABEL[review.status]}</LiveLabel>
      </Chip>
    );
  }
  if (review.verdict) {
    return (
      <Chip className={className}>
        <span aria-hidden="true" className={cn("size-1.5 rounded-full", VERDICT_TONE[review.verdict])} />
        {VERDICT_LABEL[review.verdict]}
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

/** Self-critique grade: `proven` (verified against code), `likely`, `unverified`. */
export function GradeBadge({ grade }: { grade: CritiqueGrade }) {
  return (
    <Chip
      className={cn("h-4.5 px-1 font-mono text-[10px] tracking-wide uppercase", GRADE_STYLE[grade])}
      title="Critique grade"
    >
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
        "inline-flex h-4.5 shrink-0 items-center rounded border px-1 font-mono text-[10px] leading-none whitespace-nowrap",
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
