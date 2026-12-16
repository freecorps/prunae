import { X } from "lucide-react";
import { motion } from "motion/react";
import type { KeyboardEvent, Ref } from "react";
import { INSTANT, PILL_SPRING, type InputSource } from "@/lib/motion";
import { cn } from "@/lib/utils";
import {
  formatCost,
  formatDuration,
  isRunning,
  REVIEW_FILTERS,
  reviewDurationMs,
  TRIGGER_LABEL,
  type ReviewFilter,
} from "./format";
import { CoverageMeter, ReviewStateBadge, Tag } from "./review-badges";
import type { ReviewRow } from "./types";
import { useNow } from "./use-now";

/* -------------------------------------------------------------------------------------------------------------------
 * Filter bar
 * ----------------------------------------------------------------------------------------------------------------- */

export interface ReviewFilterBarProps {
  value: ReviewFilter;
  counts: Record<ReviewFilter, number>;
  /** Where the last change came from: keyboard changes snap the indicator, pointer changes glide it. */
  source: InputSource;
  onChange: (filter: ReviewFilter, source: InputSource) => void;
  repoFilter: string | null;
  onClearRepo: () => void;
}

/**
 * Status chips with one shared indicator (`layoutId`, critically damped 220ms spring) that glides on click and snaps
 * on ←/→, so keyboard switching never waits on motion.
 */
export function ReviewFilterBar({ value, counts, source, onChange, repoFilter, onClearRepo }: ReviewFilterBarProps) {
  // Roving focus: ←/→ switch the filter and move focus with it (instantly, it is a keyboard action).
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const index = REVIEW_FILTERS.findIndex((f) => f.id === value);
    const step = event.key === "ArrowRight" ? 1 : -1;
    const next = REVIEW_FILTERS[(index + step + REVIEW_FILTERS.length) % REVIEW_FILTERS.length];
    if (!next) return;
    onChange(next.id, "keyboard");
    event.currentTarget.parentElement?.querySelector<HTMLElement>(`[data-filter="${next.id}"]`)?.focus();
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <fieldset className="m-0 flex min-w-0 flex-wrap items-center gap-0.5 border-0 p-0">
        <legend className="sr-only">Filter reviews</legend>
        {REVIEW_FILTERS.map((filter) => {
          const active = filter.id === value;
          return (
            <button
              key={filter.id}
              type="button"
              data-filter={filter.id}
              aria-pressed={active}
              tabIndex={active ? 0 : -1}
              onKeyDown={onKeyDown}
              onClick={() => onChange(filter.id, "pointer")}
              className={cn(
                "pressable relative inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring/50",
                active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {active ? (
                <motion.span
                  layoutId="reviews-filter-indicator"
                  aria-hidden="true"
                  className="absolute inset-0 rounded-md border border-border bg-accent"
                  transition={source === "keyboard" ? INSTANT : PILL_SPRING}
                />
              ) : null}
              <span className="relative">{filter.label}</span>
              <span className="relative font-mono text-[11px] text-muted-foreground tabular-nums">
                {counts[filter.id]}
              </span>
            </button>
          );
        })}
      </fieldset>
      {repoFilter ? (
        <button
          type="button"
          onClick={onClearRepo}
          aria-label={`Clear repository filter ${repoFilter}`}
          className="pressable inline-flex h-7 items-center gap-1.5 rounded-md border border-dashed border-border px-2 font-mono text-[11px] text-muted-foreground transition-colors duration-150 hover:text-foreground"
        >
          {repoFilter}
          <X className="size-3" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------------------------------------------------------
 * List
 * ----------------------------------------------------------------------------------------------------------------- */

export interface ReviewListProps {
  reviews: readonly ReviewRow[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  loading?: boolean;
  emptyLabel: string;
  ref?: Ref<HTMLUListElement>;
}

/**
 * Master list. Selection changes are frequent (j/k, ↑/↓), so they are instant: no row motion, only a static
 * highlight and an ember rule on the selected row.
 */
export function ReviewList({ reviews, selectedId, onSelect, loading = false, emptyLabel, ref }: ReviewListProps) {
  const anyRunning = reviews.some((r) => isRunning(r.status));
  const now = useNow(anyRunning);

  if (loading) {
    return (
      <div className="divide-y divide-border" aria-busy="true" aria-label="Loading reviews">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-2 px-3 py-3">
            <div className="h-3 w-2/3 rounded bg-muted" />
            <div className="h-2.5 w-1/3 rounded bg-muted" />
          </div>
        ))}
      </div>
    );
  }

  if (reviews.length === 0) {
    return <p className="px-4 py-10 text-center text-[13px] text-muted-foreground">{emptyLabel}</p>;
  }

  return (
    <ul ref={ref} aria-label="Reviews" className="divide-y divide-border">
      {reviews.map((review) => (
        <li key={review.id}>
          <ReviewListRow
            review={review}
            now={now}
            selected={review.id === selectedId}
            onSelect={() => onSelect(review.id)}
          />
        </li>
      ))}
    </ul>
  );
}

function ReviewListRow({
  review,
  now,
  selected,
  onSelect,
}: {
  review: ReviewRow;
  now: number;
  selected: boolean;
  onSelect: () => void;
}) {
  const running = isRunning(review.status);
  return (
    // Roving tab stop: only the selected row is in the tab order; j/k and ↑/↓ move the selection.
    <button
      type="button"
      id={`review-option-${review.id}`}
      aria-current={selected ? "true" : undefined}
      aria-label={`#${review.prNumber} ${review.prTitle} · ${review.repoFullName}`}
      data-review-id={review.id}
      tabIndex={selected ? 0 : -1}
      onClick={onSelect}
      className={cn(
        "relative block w-full cursor-default px-3 py-2.5 text-left outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset",
        selected ? "bg-accent" : "hover:bg-accent/50",
      )}
    >
      {selected ? <span aria-hidden="true" className="absolute inset-y-0 left-0 w-0.5 bg-ember" /> : null}
      <span className="flex items-center gap-2">
        <span className="font-mono text-[12px] text-muted-foreground tabular-nums">#{review.prNumber}</span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{review.prTitle}</span>
        <ReviewStateBadge review={review} />
      </span>
      <span className="mt-1.5 flex items-center gap-2 text-[11px] text-muted-foreground">
        <span className="max-w-[45%] truncate rounded border border-border px-1 font-mono text-[10.5px] leading-4">
          {review.repoFullName}
        </span>
        <span className="truncate">{review.prAuthor}</span>
        <Tag>{TRIGGER_LABEL[review.trigger]}</Tag>
        <span className="ml-auto font-mono tabular-nums">{formatDuration(reviewDurationMs(review, now))}</span>
      </span>
      <span className="mt-1.5 flex items-center gap-2">
        <CoverageMeter reviewed={review.filesReviewed} changed={review.filesChanged} live={running} />
        <span className="ml-auto font-mono text-[11px] text-muted-foreground tabular-nums">
          {formatCost(review.estimatedUsd, review.estimatedPlanCredits)}
        </span>
      </span>
    </button>
  );
}
