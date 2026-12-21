import { useMemo, type Ref } from "react";
import { cn } from "@/lib/utils";
import {
  formatAgeShort,
  formatDuration,
  formatUsd,
  isRunning,
  repoShortName,
  reviewDurationMs,
  reviewStateLabel,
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
 * instant: no row motion, a neutral selection, with ember reserved for hover.
 */
export function ReviewList({ reviews, selectedId, onSelect, loading = false, emptyLabel, ref }: ReviewListProps) {
  const runningCount = reviews.filter((r) => isRunning(r.status)).length;
  const now = useNow(runningCount > 0);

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
    <ul ref={ref} aria-label="Reviews" className="px-3 pb-3">
      {reviews.map((review, index) => (
        <li key={review.id}>
          {index === 0 || index === runningCount ? (
            <h3 className="px-2.5 pt-3 pb-1.5 text-xs font-medium text-muted-foreground">
              {index < runningCount ? `In progress (${runningCount})` : "Recent"}
            </h3>
          ) : null}
          <ReviewListRow
            review={review}
            now={now}
            mobile={selectedId === null}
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
  mobile,
  quiet,
  onSelect,
}: {
  review: ReviewRow;
  now: number;
  selected: boolean;
  mobile: boolean;
  quiet: boolean;
  onSelect: () => void;
}) {
  const running = isRunning(review.status);
  const failed = review.status === "failed";

  return (
    // Roving tab stop: only the selected row is in the tab order; j/k and ↑/↓ move the selection.
    <button
      type="button"
      id={`review-option-${review.id}`}
      aria-current={selected ? "true" : undefined}
      aria-label={`#${review.prNumber} ${review.prTitle} · ${review.repoFullName}`}
      aria-describedby={`review-meta-${review.id}`}
      data-review-id={review.id}
      tabIndex={selected || mobile ? 0 : -1}
      onClick={onSelect}
      className={cn(
        "grid w-full cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2.5 gap-y-1 rounded-lg px-2.5 py-3 text-left outline-none hover:bg-ember-soft dark:hover:bg-[#30251f] focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset",
        selected && "bg-accent dark:bg-[#222327]",
        quiet && !selected && "opacity-55",
      )}
    >
      <ReviewStatusGlyph review={review} className="mt-0.5 size-4" />
      <span
        className={cn("min-w-0 text-sm leading-5 font-medium wrap-anywhere", selected ? "line-clamp-2" : "truncate")}
      >
        {review.prTitle}
      </span>
      <span
        className={cn("font-mono text-[11px] tabular-nums", running ? "text-ember" : "text-muted-foreground")}
        title={new Date(review.startedAt).toLocaleString()}
      >
        {running ? `${review.filesReviewed}/${review.filesChanged}` : formatAgeShort(review.startedAt, now)}
      </span>

      <span
        id={`review-meta-${review.id}`}
        className={cn(
          "col-span-2 col-start-2 flex min-w-0 items-center gap-1.5 text-xs leading-4 whitespace-nowrap",
          failed ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {failed && review.error ? (
          <span className="truncate" title={review.error}>
            {review.error}
          </span>
        ) : (
          <>
            <span className="truncate">
              {repoShortName(review.repoFullName)} #{review.prNumber}
            </span>
            <Sep />
            <span className="truncate">{review.prAuthor}</span>
            {running ? (
              <span className="sr-only">
                live {reviewStateLabel(review)} {review.filesReviewed}/{review.filesChanged} files reviewed
              </span>
            ) : (
              <span className="sr-only">
                {reviewStateLabel(review)} {TRIGGER_LABEL[review.trigger]}{" "}
                {formatDuration(reviewDurationMs(review, now))} {formatUsd(review.estimatedUsd)}
              </span>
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
