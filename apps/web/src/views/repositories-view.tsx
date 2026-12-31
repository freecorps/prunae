import { makeFunctionReference } from "@freecorps/ember-client";
import { useQueryState } from "@freecorps/ember-react";
import { resolveReviewProfile, type ProfileLayer } from "@freecorps/prunae-core/profile";
import { ArrowDown, ArrowRight, ArrowUp, ArrowUpDown, GitBranch, RefreshCw, SlidersHorizontal } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { formatAgo, formatUsd, isRunning, reviewStateLabel } from "@/components/reviews/format";
import { ReviewStatusGlyph, Tag } from "@/components/reviews/review-badges";
import type { RepositoryRow, ReviewRow } from "@/components/reviews/types";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSession } from "@/lib/session";
import { useReviewsData } from "@/lib/use-reviews-data";
import { useListSearch } from "@/lib/list-search";
import { cn } from "@/lib/utils";
import { SegmentedControl } from "@/components/common/segmented-control";
import { ListSearch } from "@/components/common/list-search";
import { PageHeader } from "@/components/common/page-header";
import { RepoProfileSheet } from "@/components/profile/review-profile-forms";

const SYNC_FROM_GITHUB_REF = makeFunctionReference<
  "action",
  { githubInstallationId?: number; githubAccessToken?: string; organizationId?: string },
  { installations: number; repositoriesSynced: number }
>("installations:syncFromGitHub");

export interface RepositoriesViewProps {
  /** Jump to the Reviews view narrowed to one repository. */
  onOpenReviews?: (repoFullName: string) => void;
}

/** The repository's effective review profile from the dashboard layers (org defaults < repository). */
function dashboardProfile(org: ProfileLayer | undefined, repo: RepositoryRow) {
  return resolveReviewProfile({ org: org ?? {}, repo: repo.reviewLayer });
}

const PERIOD_HOURS = { "1h": 1, "24h": 24, "7d": 168, "30d": 720, "90d": 2160 };
type Period = keyof typeof PERIOD_HOURS;
const PERIODS = (Object.keys(PERIOD_HOURS) as Period[]).map((id) => ({ id, label: id }));
type ListProps = RepositoriesViewProps & { period: Period; onPeriodChange: (value: Period) => void };

function costLabel(cost: number | null) {
  return cost === null ? "\u2014" : cost > 0 && cost < 0.01 ? "<$0.01" : formatUsd(cost);
}

type Costs = Record<string, number>;
const COSTS_REF = makeFunctionReference<"query", { hours: number }, Costs>("overview:repositoryCosts");

export function RepositoriesView(props: RepositoriesViewProps) {
  const [period, onPeriodChange] = useState<Period>("30d");
  const listProps = { ...props, period, onPeriodChange };
  const { mode, reviews } = useReviewsData();
  const now = useNow(mode === "preview", 60_000);
  const { client, activeOrg } = useSession();
  if (mode === "live" && client && activeOrg && !activeOrg.id.startsWith("personal_")) {
    return <LiveRepositories key={activeOrg.shard} {...listProps} shard={activeOrg.shard} />;
  }

  const costs: Costs = {};
  const since = now - PERIOD_HOURS[period] * 3_600_000;
  for (const review of reviews) {
    if (review.startedAt < since || review.startedAt > now) continue;
    costs[review.repoId] = (costs[review.repoId] ?? 0) + review.estimatedUsd;
  }
  return <RepositoryList {...listProps} costs={costs} />;
}

function LiveRepositories({ shard, ...props }: ListProps & { shard: string }) {
  const state = useQueryState(COSTS_REF, { hours: PERIOD_HOURS[props.period] }, { shard });
  const [previous, setPrevious] = useState<{ period: Period; costs: Costs } | null>(null);
  // Keep the displayed period, values and sort order together while the next query loads.
  const pending = state.status === "loading" ? previous : null;
  return (
    <RepositoryList
      {...props}
      costs={pending?.costs ?? state.data ?? null}
      displayedPeriod={pending?.period ?? props.period}
      onPeriodChange={(period) => {
        if (state.status === "success") setPrevious({ period: props.period, costs: state.data });
        if (state.status === "error") setPrevious(null);
        props.onPeriodChange(period);
      }}
    />
  );
}

function RepositoryList({
  onOpenReviews,
  costs,
  period,
  displayedPeriod = period,
  onPeriodChange,
}: ListProps & { costs: Costs | null; displayedPeriod?: Period }) {
  const { repositories, reviews, updateReviewSettings, loading, error, mode, orgProfile } = useReviewsData();
  const { client, syncGitHubOrgs, activeOrg, runInOrg } = useSession();
  const [syncing, setSyncing] = useState(false);
  const [profileRepoId, setProfileRepoId] = useState<string | null>(null);
  const profileRepo = repositories.find((r) => r.id === profileRepoId) ?? null;
  const now = useNow(false);

  const onSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      if (client && activeOrg && !activeOrg.id.startsWith("personal_")) {
        const organizationId = activeOrg.id;
        const direct = await runInOrg(organizationId, () => client.action(SYNC_FROM_GITHUB_REF, { organizationId }));
        if (direct.repositoriesSynced > 0) {
          toast.success(`Synced ${direct.repositoriesSynced} repositories from GitHub`);
          return;
        }
      }
      if (syncGitHubOrgs) {
        const res = await syncGitHubOrgs();
        if (res.ok) {
          toast.success(
            res.syncedRepos > 0
              ? `Synced ${res.syncedRepos} repositories from GitHub`
              : "GitHub repositories are up to date",
          );
          return;
        }
        toast.error("Could not sync from GitHub", { description: res.error });
      }
    } catch (error) {
      toast.error("Could not sync from GitHub", {
        description: error instanceof Error ? error.message : "Unknown error",
      });
    } finally {
      setSyncing(false);
    }
  };

  const latestByRepo = useMemo(() => {
    const map = new Map<string, ReviewRow>();
    for (const review of reviews) {
      const current = map.get(review.repoId);
      if (!current || review.startedAt > current.startedAt) map.set(review.repoId, review);
    }
    return map;
  }, [reviews]);

  const [costSort, setCostSort] = useState<"none" | "descending" | "ascending">("none");
  const SortIcon = costSort === "descending" ? ArrowDown : costSort === "ascending" ? ArrowUp : ArrowUpDown;
  const sorted = useMemo(
    () =>
      [...repositories].sort((a, b) => {
        if (costSort !== "none" && costs) {
          const difference = (costs[a.id] ?? 0) - (costs[b.id] ?? 0);
          if (difference) return costSort === "ascending" ? difference : -difference;
        }
        return Number(b.enabled) - Number(a.enabled) || a.fullName.localeCompare(b.fullName);
      }),
    [repositories, costSort, costs],
  );

  const search = useListSearch(sorted, (repo) => repo.fullName);

  const total = costs && !loading ? search.visible.reduce((sum, repo) => sum + (costs[repo.id] ?? 0), 0) : null;
  const autoCount = repositories.filter((r) => r.enabled && r.autoReview).length;

  const toggle = async (repo: RepositoryRow, next: boolean) => {
    const ok = await updateReviewSettings([{ repoId: repo.id, autoReview: next }]).catch(() => false);
    if (ok) {
      toast.success(next ? `Auto-review on for ${repo.fullName}` : `Auto-review off for ${repo.fullName}`, {
        description: next
          ? "New and updated pull requests are reviewed automatically."
          : "Mention @prunae to review on demand.",
      });
    } else {
      toast.error(`Couldn't update ${repo.fullName}`, { description: "The Prunae API did not accept the change." });
    }
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title="Repositories"
        description="Tune each repository's review profile and time budget. Changes apply to future reviews."
        meta={`${repositories.length} repos · ${autoCount} auto-review`}
        {...(mode === "live"
          ? {
              actions: (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="pressable h-7 gap-1.5 px-2.5 text-[12px]"
                  disabled={syncing}
                  onClick={() => void onSync()}
                >
                  <RefreshCw className={cn("size-3", syncing && "animate-spin")} aria-hidden="true" />
                  {syncing ? "Syncing…" : "Sync from GitHub"}
                </Button>
              ),
            }
          : {})}
      />

      <div className="flex flex-wrap items-center gap-3">
        {search.searchable ? (
          <ListSearch
            label="Search repositories"
            value={search.query}
            onChange={search.setQuery}
            className="w-full sm:max-w-72"
          />
        ) : null}
        <div className="flex flex-wrap items-center gap-3 sm:ml-auto">
          <SegmentedControl
            label="Cost period"
            options={PERIODS}
            value={period}
            onChange={onPeriodChange}
            layoutId="repository-cost-period"
            variant="track"
          />
          <div className="flex items-baseline gap-2 text-[12px] text-muted-foreground">
            {search.searching ? "Filtered total" : "Total cost"}
            <output
              aria-label="Total cost"
              aria-busy={displayedPeriod !== period}
              className="min-w-[10ch] text-right font-mono text-[13px] font-medium text-foreground tabular-nums"
            >
              {costLabel(total)}
            </output>
          </div>
        </div>
      </div>

      <div className="@container overflow-hidden rounded-xl border border-border bg-card">
        <Table className="repository-table text-[13px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-9 pl-4 text-[11px] font-medium tracking-wide uppercase">Repository</TableHead>
              <TableHead className="h-9 text-[11px] font-medium tracking-wide uppercase">Branch</TableHead>
              <TableHead className="h-9 w-32 text-[11px] font-medium tracking-wide uppercase">Profile</TableHead>
              <TableHead className="h-9 w-28 text-[11px] font-medium tracking-wide uppercase">Budget</TableHead>
              <TableHead
                className="h-9 w-28 pr-4 text-right text-[11px] font-medium tracking-wide uppercase"
                aria-sort={costSort}
              >
                <button
                  type="button"
                  className="inline-flex h-full items-center gap-1 rounded-sm uppercase hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  title={
                    costSort === "ascending"
                      ? "Restore default order"
                      : costSort === "descending"
                        ? "Sort by estimated cost in USD, lowest first"
                        : "Sort by estimated cost in USD, highest first"
                  }
                  onClick={() =>
                    setCostSort(costSort === "none" ? "descending" : costSort === "descending" ? "ascending" : "none")
                  }
                >
                  Cost ({displayedPeriod})
                  <SortIcon className="size-3" aria-hidden="true" />
                </button>
              </TableHead>
              <TableHead className="h-9 text-[11px] font-medium tracking-wide uppercase">Last review</TableHead>
              <TableHead className="h-9 w-28 text-[11px] font-medium tracking-wide uppercase">Auto-review</TableHead>
              <TableHead className="h-9 pr-4">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={8} className="py-8 text-center text-muted-foreground">
                  Loading repositories…
                </TableCell>
              </TableRow>
            ) : sorted.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={8} className="py-10 text-center text-muted-foreground">
                  {error
                    ? `Repositories could not be loaded: ${error}`
                    : mode === "live"
                      ? "No repositories yet. Install the Prunae GitHub App on a repository to connect it."
                      : "No repositories in this workspace."}
                </TableCell>
              </TableRow>
            ) : search.visible.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={8} className="py-10 text-center text-muted-foreground">
                  No repositories match this search.
                </TableCell>
              </TableRow>
            ) : (
              search.visible.map((repo) => {
                const latest = latestByRepo.get(repo.id);
                const cost = costs ? (costs[repo.id] ?? 0) : null;
                const auto = repo.autoReview;
                const profile = dashboardProfile(orgProfile?.values, repo);
                const overrides = Object.keys(repo.reviewLayer).length;
                return (
                  <TableRow key={repo.id} className={cn(!repo.enabled && "text-muted-foreground")}>
                    <TableCell className="pl-4 whitespace-normal">
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            !repo.enabled ? "bg-muted-foreground/40" : auto ? "bg-success" : "bg-muted-foreground/60",
                          )}
                        />
                        <span className="min-w-0 font-mono text-[12.5px] wrap-anywhere" title={repo.fullName}>
                          <span className="text-muted-foreground">{repo.owner}/</span>
                          <span className={cn(repo.enabled && "text-foreground")}>{repo.name}</span>
                          {!repo.enabled ? (
                            <>
                              {" "}
                              <Tag>not installed</Tag>
                            </>
                          ) : null}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className="inline-flex max-w-24 items-center gap-1 font-mono text-[11.5px] text-muted-foreground">
                        <GitBranch className="size-3" aria-hidden="true" />
                        <span className="truncate" title={repo.defaultBranch}>
                          {repo.defaultBranch}
                        </span>
                      </span>
                    </TableCell>
                    <TableCell>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="pressable -ml-2 h-7 gap-1.5 px-2 font-mono text-[12px]"
                        aria-label={`Edit review profile for ${repo.fullName}`}
                        onClick={() => setProfileRepoId(repo.id)}
                      >
                        <SlidersHorizontal className="size-3 text-muted-foreground" aria-hidden="true" />
                        {profile.level}
                        {overrides > 0 ? (
                          <span className="text-[11px] text-muted-foreground tabular-nums">+{overrides}</span>
                        ) : null}
                      </Button>
                    </TableCell>
                    <TableCell>
                      <span className="text-xs text-muted-foreground @[950px]:hidden">Budget</span>
                      <ReviewBudget repo={repo} seconds={profile.values["budget.time_seconds"]} />
                    </TableCell>
                    <TableCell className="pr-4 text-right font-mono text-[12px] tabular-nums">
                      {costLabel(cost)}
                    </TableCell>
                    <TableCell>
                      {latest ? (
                        <span className="inline-grid grid-cols-[auto_1fr] items-center gap-x-1.5 text-[12.5px]">
                          <ReviewStatusGlyph review={latest} srLabel={false} />
                          <span className={cn(isRunning(latest.status) ? "text-ember" : "text-foreground")}>
                            {reviewStateLabel(latest)}
                          </span>
                          <span className="col-start-2 font-mono text-[11px] text-muted-foreground tabular-nums">
                            {isRunning(latest.status)
                              ? `#${latest.prNumber}`
                              : formatAgo(latest.completedAt ?? latest.startedAt, now)}
                          </span>
                        </span>
                      ) : (
                        <span className="text-[12px] text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell className="align-middle whitespace-nowrap">
                      <span className="mr-2 text-xs text-muted-foreground @[950px]:hidden">Auto-review</span>
                      <Switch
                        className="align-middle"
                        size="sm"
                        checked={repo.enabled && auto}
                        disabled={!repo.enabled}
                        aria-label={`Auto-review ${repo.fullName}`}
                        onCheckedChange={(checked) => void toggle(repo, checked)}
                      />
                    </TableCell>
                    <TableCell className="pr-4 text-right">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="pressable h-7 gap-1 px-2 text-[12px] text-muted-foreground hover:text-foreground"
                        aria-label={`Show reviews for ${repo.fullName}`}
                        onClick={() => onOpenReviews?.(repo.fullName)}
                      >
                        Reviews
                        <ArrowRight className="size-3" aria-hidden="true" />
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>
      <RepoProfileSheet repo={profileRepo} onOpenChange={(open) => !open && setProfileRepoId(null)} />
    </div>
  );
}

/** The effective budget (`seconds`); picking one records it as a repository override. */
function ReviewBudget({ repo, seconds: effective }: { repo: RepositoryRow; seconds: number }) {
  const { updateReviewSettings } = useReviewsData();
  const [saving, setSaving] = useState(false);
  const options = [...new Set([120, 300, 600, 900, effective])].sort((a, b) => a - b);
  const change = async (seconds: number) => {
    setSaving(true);
    const saved = await updateReviewSettings([{ repoId: repo.id, timeBudgetSeconds: seconds }]).catch(() => false);
    setSaving(false);
    if (!saved) {
      toast.error(`Couldn't save the review budget for ${repo.fullName}`);
    }
  };
  const label = (seconds: number) => (seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds}s`);
  return (
    <Select
      value={String(effective)}
      disabled={!repo.enabled || saving}
      onValueChange={(value) => void change(Number(value))}
    >
      <SelectTrigger
        size="sm"
        className="h-7 w-24 font-mono text-[12px] tabular-nums"
        aria-label={`Review budget for ${repo.fullName}`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" align="end">
        {options.map((seconds) => (
          <SelectItem key={seconds} value={String(seconds)} className="font-mono text-[12px] tabular-nums">
            {label(seconds)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
