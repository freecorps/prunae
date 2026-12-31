import { BookMarked, Search, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useDefaultLayout, type LayoutStorage } from "react-resizable-panels";
import { SearchableSelect } from "@/components/common/searchable-select";
import { SegmentedControl } from "@/components/common/segmented-control";
import { ShellToolbar } from "@/components/layout/shell-toolbar";
import {
  defaultDetailTab,
  matchesFilter,
  isRunning,
  REVIEW_FILTERS,
  type DetailTab,
  type ReviewFilter,
} from "@/components/reviews/format";
import { ReviewDetailPanel } from "@/components/reviews/review-detail";
import { ReviewList } from "@/components/reviews/review-list";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { readHashParam } from "@/lib/views";
import { useReviewDetail, useReviewsData } from "@/lib/use-reviews-data";

export interface ReviewsViewProps {
  /** Repository full name to narrow the list to (set from the Repositories view). */
  repoFilter?: string | null;
  onRepoFilterChange?: (repo: string | null) => void;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

const DESKTOP_QUERY = "(min-width: 960px)";

function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState(() =>
    typeof window === "undefined" || typeof window.matchMedia !== "function"
      ? true
      : window.matchMedia(DESKTOP_QUERY).matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(DESKTOP_QUERY);
    const onChange = () => setDesktop(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return desktop;
}

/** localStorage that never throws (private windows, blocked storage): the split just stops persisting. */
const splitStorage: LayoutStorage = {
  getItem(key) {
    try {
      return globalThis.localStorage?.getItem(key) ?? null;
    } catch {
      return null;
    }
  },
  setItem(key, value) {
    try {
      globalThis.localStorage?.setItem(key, value);
    } catch {
      // non-persistent is fine
    }
  },
};

/**
 * Reviews: a full-bleed, keyboard-first inbox. Filters live in the top bar; the list and the detail sit edge to
 * edge with a draggable divider and their own scroll. `j`/`k` (or ↑/↓) move the selection, `Enter` moves focus into
 * the detail, `Esc` returns to the list. Selection never animates; only live state inside the detail moves.
 */
export function ReviewsView({ repoFilter = null, onRepoFilterChange }: ReviewsViewProps) {
  const data = useReviewsData();
  const desktop = useIsDesktop();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The review opened because nothing was picked. It stays open when a newer one arrives above it.
  const [autoId, setAutoId] = useState<string | null>(null);
  // The review of a deep link until the list has it. Older reviews never get there: they open on their own.
  const [linkId, setLinkId] = useState<string | null>(() => readHashParam("review"));
  // The tab someone picked sticks while they move through reviews; until then each review opens on its default.
  const [chosenTab, setChosenTab] = useState<DetailTab | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(!desktop && linkId !== null);
  const listRef = useRef<HTMLUListElement>(null);
  const detailRef = useRef<HTMLElement>(null);

  const repositoryOptions = useMemo(() => {
    const names = new Set(data.repositories.map((repo) => repo.fullName));
    if (repoFilter) names.add(repoFilter);
    return [
      { value: "all", label: "All repositories" },
      ...Array.from(names)
        .sort((a, b) => a.localeCompare(b))
        .map((name) => ({ value: name, label: name })),
    ];
  }, [data.repositories, repoFilter]);

  const inRepo = useMemo(
    () => (repoFilter ? data.reviews.filter((r) => r.repoFullName === repoFilter) : data.reviews),
    [data.reviews, repoFilter],
  );
  const matches = useMemo(() => {
    const term = query.trim().toLowerCase();
    return inRepo.filter((r) =>
      [r.prTitle, r.repoFullName, r.prAuthor, `#${r.prNumber}`].some((field) => field.toLowerCase().includes(term)),
    );
  }, [inRepo, query]);
  const counts = useMemo(() => {
    const result = {} as Record<ReviewFilter, number>;
    for (const f of REVIEW_FILTERS) result[f.id] = matches.filter((r) => matchesFilter(r, f.id)).length;
    return result;
  }, [matches]);
  const visible = useMemo(
    () =>
      matches
        .filter((r) => matchesFilter(r, filter))
        .sort((a, b) => Number(isRunning(b.status)) - Number(isRunning(a.status))),
    [matches, filter],
  );

  // The selection follows the filter: a review that falls out of the list hands selection to the first visible one.
  const isVisible = (id: string | null) => visible.some((r) => r.id === id);
  const activeId =
    linkId ?? (isVisible(selectedId) ? selectedId : isVisible(autoId) ? autoId : (visible[0]?.id ?? null));
  if (!linkId && !data.reviewsLoading && !isVisible(selectedId) && autoId !== activeId) setAutoId(activeId);
  const detail = useReviewDetail(activeId);
  const tab = chosenTab ?? defaultDetailTab(activeId ? detail : null);

  // Keep the summary in view when keyboard navigation changes the review, without moving focus.
  useLayoutEffect(() => {
    if (detailRef.current) detailRef.current.scrollTop = 0;
  }, [activeId]);

  // Deep links (`#/reviews?review=<id>`, from ⌘K or a shared URL): each link is applied once, when its review is in
  // the snapshot; it selects the review and widens the filters if they would hide it.
  const pendingLink = useRef<string | null>(linkId);
  /** Leaves a link whose review is not in the list. */
  const dropLink = useCallback(() => {
    if (pendingLink.current === null) return;
    pendingLink.current = null;
    setLinkId(null);
    window.history.replaceState(window.history.state, "", "#/reviews");
  }, []);
  function pickRepository(value: string) {
    const repo = value === "all" ? null : value;
    const linkedId = readHashParam("review");
    if (repo && linkedId) {
      const linked =
        data.reviews.find((r) => r.id === linkedId) ?? (detail?.review.id === linkedId ? detail.review : undefined);
      if (linkId && detail === null) {
        dropLink();
      } else if (!linked) {
        // Repository options arrive before their reviews. Remember which choice takes
        // precedence for this history entry, even if the page reloads before delivery.
        window.history.replaceState({ ...window.history.state, pickedRepo: repo }, "");
      } else if (linked.repoFullName !== repo) {
        pendingLink.current = null;
        setLinkId(null);
        window.history.replaceState(window.history.state, "", "#/reviews");
      }
    }
    onRepoFilterChange?.(repo);
  }
  // Without the repositories, a detail does not say which one it belongs to.
  const linkedDetail = data.loading ? undefined : detail?.review;
  const latest = useRef({ reviews: data.reviews, linkedDetail, filter, repoFilter, desktop, onRepoFilterChange });
  useEffect(() => {
    latest.current = { reviews: data.reviews, linkedDetail, filter, repoFilter, desktop, onRepoFilterChange };
  });
  const followLink = useCallback(() => {
    const id = pendingLink.current;
    const state = latest.current;
    const listed = id ? state.reviews.find((r) => r.id === id) : undefined;
    const review = listed ?? (state.linkedDetail?.id === id ? state.linkedDetail : undefined);
    if (!id || !review) return;
    if (window.history.state?.pickedRepo) {
      const { pickedRepo, ...rest } = window.history.state;
      if (pickedRepo === state.repoFilter && review.repoFullName !== pickedRepo) {
        pendingLink.current = null;
        setLinkId(null);
        window.history.replaceState(rest, "", "#/reviews");
        return;
      }
      window.history.replaceState(rest, "");
    }
    if (!listed) {
      if (state.repoFilter && review.repoFullName !== state.repoFilter) state.onRepoFilterChange?.(null);
      return;
    }
    pendingLink.current = null;
    setLinkId(null);
    setQuery("");
    setSelectedId(id);
    if (state.repoFilter && review.repoFullName !== state.repoFilter) state.onRepoFilterChange?.(null);
    if (!matchesFilter(review, state.filter)) setFilter("all");
    if (!state.desktop) setMobileDetailOpen(true);
    requestAnimationFrame(() => document.getElementById(`review-option-${id}`)?.scrollIntoView?.({ block: "nearest" }));
  }, []);
  useEffect(() => {
    const onHashChange = () => {
      const id = readHashParam("review");
      pendingLink.current = id;
      setLinkId(id);
      if (id && !latest.current.desktop) setMobileDetailOpen(true);
      followLink();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [followLink]);
  useEffect(() => {
    followLink();
  }, [data.reviews, linkedDetail, followLink]);

  const select = useCallback(
    (id: string) => {
      dropLink();
      setSelectedId(id);
      if (!desktop) setMobileDetailOpen(true);
    },
    [desktop, dropLink],
  );
  const changeMobileDetail = (open: boolean) => {
    if (!open) dropLink();
    setMobileDetailOpen(open);
  };

  const move = useCallback(
    (step: 1 | -1) => {
      if (visible.length === 0) return;
      const index = visible.findIndex((r) => r.id === activeId);
      const next = visible[Math.min(visible.length - 1, Math.max(0, index + step))];
      if (!next) return;
      dropLink();
      setSelectedId(next.id);
      const row = document.getElementById(`review-option-${next.id}`);
      row?.scrollIntoView?.({ block: "nearest" });
      if (listRef.current?.contains(document.activeElement)) row?.focus();
    },
    [activeId, dropLink, visible],
  );

  useEffect(() => {
    if (!desktop) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingTarget(event.target)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const inDetail = Boolean(target && detailRef.current?.contains(target));
      // ↑/↓ and Enter belong to the list only when focus is on it (or nowhere): elsewhere they scroll or press.
      const onList = !target || target === document.body || Boolean(listRef.current?.contains(target));

      if (event.key === "/" && !inDetail) {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (event.key === "j" || (event.key === "ArrowDown" && onList)) {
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
  }, [activeId, desktop, move]);

  const split = useDefaultLayout({ id: "prunae-reviews-split", storage: splitStorage });

  const emptyLabel = data.error
    ? "Reviews could not be loaded."
    : repoFilter && inRepo.length === 0
      ? `No reviews yet for ${repoFilter}.`
      : data.reviews.length === 0
        ? data.mode === "live"
          ? "No reviews yet. Open a pull request on a connected repository, or mention @prunae."
          : "No reviews in this workspace."
        : "No reviews match this filter.";

  const list = (
    <div className="flex h-full min-h-0 flex-col bg-muted/25 dark:bg-sidebar">
      <label className="mx-3 mt-4 mb-2 flex shrink-0 items-center gap-2 rounded-lg border bg-inset px-3 text-muted-foreground focus-within:ring-2 focus-within:ring-ring/50">
        <Search className="size-4" aria-hidden="true" />
        <input
          type="search"
          ref={searchRef}
          aria-label="Search reviews"
          placeholder="Search reviews"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setQuery("");
              event.currentTarget.blur();
            }
          }}
          className="h-10 min-w-0 flex-1 text-base text-foreground outline-none placeholder:text-muted-foreground md:text-sm"
        />
        {desktop && !query ? (
          <kbd aria-hidden="true" className="rounded border px-1 text-xs">
            /
          </kbd>
        ) : null}
      </label>
      <div className="mx-3 mb-1 flex shrink-0 items-center gap-1">
        <SearchableSelect
          aria-label="Filter by repository"
          searchLabel="Search repositories"
          emptyText="No repositories found."
          icon={<BookMarked aria-hidden="true" />}
          size="sm"
          className="min-w-0 flex-1 text-[13px] *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1"
          value={repoFilter ?? "all"}
          options={repositoryOptions}
          onValueChange={pickRepository}
        >
          <span className="truncate">{repoFilter ?? "All repositories"}</span>
        </SearchableSelect>
        {repoFilter ? (
          <button
            type="button"
            onClick={() => onRepoFilterChange?.(null)}
            aria-label={`Clear repository filter ${repoFilter}`}
            className="pressable inline-flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {data.error ? (
        <p
          role="alert"
          className="mx-3 mt-2 rounded-lg border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs"
        >
          Some reviews may be missing: {data.error}
        </p>
      ) : null}
      <div className="relative min-h-0 flex-1 overflow-y-auto">
        <ReviewList
          ref={listRef}
          reviews={visible}
          selectedId={desktop ? activeId : mobileDetailOpen ? activeId : null}
          onSelect={select}
          loading={data.loading || (data.reviewsLoading && visible.length === 0)}
          emptyLabel={emptyLabel}
        />
      </div>
      {desktop ? <KeyHints /> : null}
    </div>
  );

  const detailPanel = (
    <ReviewDetailPanel
      ref={detailRef}
      detail={activeId ? detail : null}
      tab={tab}
      onTabChange={setChosenTab}
      onFeedback={data.sendFeedback}
      {...(linkId ? { emptyLabel: "This review was not found in this organization." } : {})}
      {...(desktop ? {} : { onBack: () => changeMobileDetail(false) })}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ShellToolbar>
        <ReviewFilters value={filter} counts={counts} onChange={setFilter} />
      </ShellToolbar>

      {desktop ? (
        <ResizablePanelGroup
          id="prunae-reviews-split"
          orientation="horizontal"
          className="min-h-0 flex-1"
          {...(split.defaultLayout ? { defaultLayout: split.defaultLayout } : {})}
          onLayoutChanged={split.onLayoutChanged}
        >
          <ResizablePanel
            id="list"
            defaultSize="380px"
            minSize="300px"
            maxSize="620px"
            groupResizeBehavior="preserve-pixel-size"
            className="h-full"
          >
            {list}
          </ResizablePanel>
          <ResizableHandle aria-label="Resize review list" />
          <ResizablePanel id="detail" minSize="420px" className="h-full">
            {detailPanel}
          </ResizablePanel>
        </ResizablePanelGroup>
      ) : (
        <>
          <div className="min-h-0 flex-1">{list}</div>
          <Drawer open={mobileDetailOpen && activeId !== null} onOpenChange={changeMobileDetail}>
            <DrawerContent className="h-dvh pb-[env(safe-area-inset-bottom)] data-[vaul-drawer-direction=bottom]:max-h-dvh data-[vaul-drawer-direction=bottom]:rounded-none">
              <DrawerTitle className="sr-only">Review detail</DrawerTitle>
              <DrawerDescription className="sr-only">
                Findings, pipeline and diagnostics of the review
              </DrawerDescription>
              <div className="min-h-0 flex-1">{detailPanel}</div>
            </DrawerContent>
          </Drawer>
        </>
      )}
    </div>
  );
}

function ReviewFilters({
  value,
  counts,
  onChange,
}: {
  value: ReviewFilter;
  counts: Record<ReviewFilter, number>;
  onChange: (filter: ReviewFilter) => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-2 overflow-x-auto [scrollbar-width:none]">
      <span aria-hidden="true" className="text-muted-foreground/50">
        /
      </span>
      <SegmentedControl
        label="Filter reviews"
        layoutId="reviews-filter-indicator"
        className="flex-nowrap [&_button]:shrink-0 [&_button]:whitespace-nowrap"
        value={value}
        onChange={onChange}
        options={REVIEW_FILTERS.map((f) => ({ id: f.id, label: f.label, count: counts[f.id] }))}
      />
    </div>
  );
}

function KeyHints() {
  return (
    <p className="flex shrink-0 items-center gap-3 border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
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
        <kbd
          key={key}
          className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border px-1 font-mono text-[10px]"
        >
          {key}
        </kbd>
      ))}
      <span className="ml-0.5">{children}</span>
    </span>
  );
}
