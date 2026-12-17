import { useMemo, type Ref } from "react";
import { cn } from "@/lib/utils";
import {
  formatAgeShort,
  formatDuration,
  formatUsd,
  isRunning,
  repoShortName,
  reviewDurationMs,
  STATUS_LABEL,
  TRIGGER_LABEL,
} from "./format";
import { ReviewStatusGlyph } from "./review-badges";
import type { ReviewRow } from "./types";
import { useNow } from "./use-now";

export interface ReviewListProps {
  reviews: readonly ReviewRow[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  loading?: boolean;
  emptyLabel: string;
  ref?: Ref<HTMLUListElement>;
}

/**
 * Master list: two lines per review. A status glyph carries the state (no bordered badges), the title gets the
 * whole first line, and the second line is plain meta text. Selection changes are frequent (j/k, ↑/↓), so they are
 * instant: no row motion, only a static highlight and an ember rule on the selected row.
 */
export function ReviewList({ reviews, selectedId, onSelect, loading = false, emptyLabel, ref }: ReviewListProps) {
  const anyRunning = reviews.some((r) => isRunning(r.status));
  const now = useNow(anyRunning);

  // A canceled run of a PR that has a newer run is noise: keep it listed, but quiet.
  const superseded = useMemo(() => {
    const seen = new Set<string>();
    const result = new Set<string>();
    for (const review of reviews) {
      const key = `${review.repoFullName}#${review.prNumber}`;
      if (review.status === "canceled" && seen.has(key)) result.add(review.id);
      seen.add(key);
    }
    return result;
  }, [reviews]);

  if (loading) {
    return (
      <div className="divide-y divide-border" aria-busy="true" aria-label="Loading reviews">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="space-y-2 px-4 py-3">
            <div className="h-3 w-2/3 rounded bg-muted" />
            <div className="h-2.5 w-1/3 rounded bg-muted/70" />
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
            quiet={superseded.has(review.id)}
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
  quiet,
  onSelect,
}: {
  review: ReviewRow;
  now: number;
  selected: boolean;
  quiet: boolean;
  onSelect: () => void;
}) {
  const running = isRunning(review.status);
  const failed = review.status === "failed";
  const coverage = review.filesChanged > 0 ? Math.min(1, review.filesReviewed / review.filesChanged) : 0;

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
        "relative grid w-full cursor-default grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 px-4 py-2.5 text-left outline-none transition-colors duration-100 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset",
        selected ? "bg-accent" : "hover:bg-accent/50",
        quiet && !selected && "opacity-55",
      )}
    >
      {selected ? <span aria-hidden="true" className="absolute inset-y-0 left-0 w-0.5 bg-ember" /> : null}
      <ReviewStatusGlyph review={review} />
      <span className="min-w-0 truncate text-[13px] leading-5 font-medium">
        <span className="mr-1.5 font-mono text-[12px] font-normal text-muted-foreground tabular-nums">
          #{review.prNumber}
        </span>
        {review.prTitle}
      </span>
      <span
        className={cn("font-mono text-[11px] tabular-nums", running ? "text-ember" : "text-muted-foreground")}
        title={new Date(review.startedAt).toLocaleString()}
      >
        {running ? "live" : formatAgeShort(review.startedAt, now)}
      </span>

      <span
        className={cn(
          "col-span-2 col-start-2 flex min-w-0 items-center gap-1.5 text-[11.5px] leading-4 whitespace-nowrap",
          failed ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {failed && review.error ? (
          <span className="truncate" title={review.error}>
            {review.error}
          </span>
        ) : (
          <>
            <span className="truncate">{repoShortName(review.repoFullName)}</span>
            <Sep />
            <span className="truncate">{review.prAuthor}</span>
            <Sep />
            {running ? (
              <>
                <span className="text-ember">{STATUS_LABEL[review.status]}</span>
                <Sep />
                <span
                  aria-hidden="true"
                  className="relative h-[3px] w-8 shrink-0 overflow-hidden rounded-full bg-muted"
                >
                  <span
                    className="absolute inset-0 origin-left rounded-full bg-ember transition-transform duration-300 ease-[var(--ease-out-strong)] motion-reduce:transition-none"
                    style={{ transform: `scaleX(${coverage})` }}
                  />
                </span>
                <span className="font-mono text-[11px] tabular-nums">
                  {review.filesReviewed}/{review.filesChanged}
                  <span className="sr-only"> files reviewed</span>
                </span>
              </>
            ) : (
              <>
                <span>{review.status === "canceled" ? "canceled" : TRIGGER_LABEL[review.trigger]}</span>
                <Sep />
                <span className="font-mono text-[11px] tabular-nums">
                  {formatDuration(reviewDurationMs(review, now))}
                </span>
                <Sep />
                <span
                  className="font-mono text-[11px] tabular-nums"
                  title={`${review.estimatedPlanCredits.toFixed(3)} plan credits`}
                >
                  {formatUsd(review.estimatedUsd)}
                </span>
              </>
            )}
          </>
        )}
      </span>
    </button>
  );
}

function Sep() {
  return (
    <span aria-hidden="true" className="text-muted-foreground/50">
      ·
    </span>
  );
}
