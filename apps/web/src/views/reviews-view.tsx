import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isRunning, matchesFilter, REVIEW_FILTERS, type ReviewFilter } from "@/components/reviews/format";
import { LiveDot } from "@/components/reviews/review-badges";
import { ReviewDetailPanel } from "@/components/reviews/review-detail";
import { ReviewFilterBar, ReviewList } from "@/components/reviews/review-list";
import type { InputSource } from "@/lib/motion";
import { useReviewDetail, useReviewsData } from "@/lib/use-reviews-data";
import { ViewHeader } from "./placeholder-view";

export interface ReviewsViewProps {
  /** Repository full name to narrow the list to (set from the Repositories view). */
  repoFilter?: string | null;
  onRepoFilterChange?: (repo: string | null) => void;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/**
 * Reviews: a keyboard-first master-detail split. `j`/`k` (or ↑/↓) move the selection, `Enter` moves focus into the
 * detail, `Esc` returns to the list (and closes the diagnostics drawer first when it is open). Selection never
 * animates; the live pipeline inside the detail is the only thing that moves.
 */
export function ReviewsView({ repoFilter = null, onRepoFilterChange }: ReviewsViewProps) {
  const data = useReviewsData();
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [filterSource, setFilterSource] = useState<InputSource>("pointer");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);
  const detailRef = useRef<HTMLElement>(null);

  const inRepo = useMemo(
    () => (repoFilter ? data.reviews.filter((r) => r.repoFullName === repoFilter) : data.reviews),
    [data.reviews, repoFilter],
  );
  const counts = useMemo(() => {
    const result = {} as Record<ReviewFilter, number>;
    for (const f of REVIEW_FILTERS) result[f.id] = inRepo.filter((r) => matchesFilter(r, f.id)).length;
    return result;
  }, [inRepo]);
  const visible = useMemo(() => inRepo.filter((r) => matchesFilter(r, filter)), [inRepo, filter]);

  // The selection follows the filter: a review that falls out of the list hands selection to the first visible one.
  const activeId = visible.some((r) => r.id === selectedId) ? selectedId : (visible[0]?.id ?? null);
  const detail = useReviewDetail(activeId);

  const select = useCallback((id: string) => {
    setSelectedId(id);
    setDiagnosticsOpen(false);
  }, []);

  const move = useCallback(
    (step: 1 | -1) => {
      if (visible.length === 0) return;
      const index = visible.findIndex((r) => r.id === activeId);
      const next = visible[Math.min(visible.length - 1, Math.max(0, index + step))];
      if (!next) return;
      select(next.id);
      const row = document.getElementById(`review-option-${next.id}`);
      row?.scrollIntoView?.({ block: "nearest" });
      if (listRef.current?.contains(document.activeElement)) row?.focus();
    },
    [activeId, select, visible],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target) || diagnosticsOpen) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const inDetail = Boolean(target && detailRef.current?.contains(target));
      // ↑/↓ and Enter belong to the list only when focus is on it (or nowhere): elsewhere they scroll or press.
      const onList = !target || target === document.body || Boolean(listRef.current?.contains(target));

      if (event.key === "j" || (event.key === "ArrowDown" && onList)) {
        event.preventDefault();
        move(1);
      } else if (event.key === "k" || (event.key === "ArrowUp" && onList)) {
        event.preventDefault();
        move(-1);
      } else if (event.key === "Enter" && onList && activeId) {
        event.preventDefault();
        detailRef.current?.focus();
      } else if (event.key === "Escape" && inDetail && activeId) {
        event.preventDefault();
        document.getElementById(`review-option-${activeId}`)?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeId, diagnosticsOpen, move]);

  const anyRunning = data.reviews.some((r) => isRunning(r.status));
  const emptyLabel =
    data.reviews.length === 0
      ? data.mode === "live"
        ? "No reviews yet. Open a pull request on a connected repository, or mention @prunae."
        : "No reviews in this workspace."
      : "No reviews match this filter.";

  return (
    <div className="space-y-5">
      <div className="flex items-end justify-between gap-4">
        <ViewHeader
          title="Reviews"
          description="Staged reviews and their findings, updating live as each stage finishes."
        />
        <SourceIndicator mode={data.mode} running={anyRunning} />
      </div>

      <ReviewFilterBar
        value={filter}
        counts={counts}
        source={filterSource}
        onChange={(next, source) => {
          setFilterSource(source);
          setFilter(next);
        }}
        repoFilter={repoFilter}
        onClearRepo={() => onRepoFilterChange?.(null)}
      />

      <div className="grid overflow-hidden rounded-xl border border-border bg-card lg:h-[calc(100svh-15rem)] lg:min-h-[520px] lg:grid-cols-[minmax(300px,380px)_minmax(0,1fr)]">
        <div className="flex min-h-0 flex-col border-b border-border lg:border-r lg:border-b-0">
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ReviewList
              ref={listRef}
              reviews={visible}
              selectedId={activeId}
              onSelect={select}
              loading={data.loading}
              emptyLabel={emptyLabel}
            />
          </div>
          <KeyHints />
        </div>
        <div className="min-h-0 overflow-y-auto">
          <ReviewDetailPanel
            ref={detailRef}
            detail={activeId ? detail : null}
            diagnosticsOpen={diagnosticsOpen}
            onDiagnosticsOpenChange={setDiagnosticsOpen}
            onFeedback={data.sendFeedback}
          />
        </div>
      </div>
    </div>
  );
}

function SourceIndicator({ mode, running }: { mode: "live" | "preview"; running: boolean }) {
  if (mode === "preview" && !running) return null;
  return (
    <span
      title="Data source"
      className="mb-0.5 inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2 py-1 font-mono text-[10.5px] tracking-wide text-muted-foreground uppercase"
    >
      {running ? <LiveDot pulse /> : <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />}
      {mode === "live" ? "Live" : "Preview"}
    </span>
  );
}

function KeyHints() {
  return (
    <p className="hidden items-center gap-3 border-t border-border px-3 py-2 text-[11px] text-muted-foreground lg:flex">
      <Hint keys={["j", "k"]}>move</Hint>
      <Hint keys={["↵"]}>open</Hint>
      <Hint keys={["esc"]}>back</Hint>
    </p>
  );
}

function Hint({ keys, children }: { keys: string[]; children: string }) {
  return (
    <span className="inline-flex items-center gap-1">
      {keys.map((key) => (
        <kbd key={key} className="rounded border border-border bg-background px-1 font-mono text-[10px] leading-4">
          {key}
        </kbd>
      ))}
      {children}
    </span>
  );
}
