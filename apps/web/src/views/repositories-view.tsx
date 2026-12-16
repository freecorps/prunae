import { makeFunctionReference } from "@freecorps/ember-client";
import { ArrowRight, GitBranch, RefreshCw } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { formatAgo, isRunning } from "@/components/reviews/format";
import { ReviewStateBadge, Tag } from "@/components/reviews/review-badges";
import type { RepositoryRow, ReviewRow } from "@/components/reviews/types";
import { useNow } from "@/components/reviews/use-now";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSession } from "@/lib/session";
import { useReviewsData } from "@/lib/use-reviews-data";
import { cn } from "@/lib/utils";
import { ViewHeader } from "./placeholder-view";

const SYNC_FROM_GITHUB_REF = makeFunctionReference<
  "action",
  { githubInstallationId?: number; githubAccessToken?: string },
  { installations: number; repositoriesSynced: number }
>("installations:syncFromGitHub");

export interface RepositoriesViewProps {
  /** Jump to the Reviews view narrowed to one repository. */
  onOpenReviews?: (repoFullName: string) => void;
}

/** Connected repositories: whether Prunae reviews each one on its own, its budget and its latest verdict. */
export function RepositoriesView({ onOpenReviews }: RepositoriesViewProps) {
  const { repositories, reviews, updateReviewSettings, loading, mode } = useReviewsData();
  const { client, syncGitHubOrgs } = useSession();
  // Optimistic switch positions until the source of truth catches up (or the call fails and they roll back).
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [syncing, setSyncing] = useState(false);
  const now = useNow(false);

  const onSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      if (client) {
        const direct = await client.action(SYNC_FROM_GITHUB_REF, {});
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

  const sorted = useMemo(
    () =>
      [...repositories].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.fullName.localeCompare(b.fullName)),
    [repositories],
  );

  const autoOf = (repo: RepositoryRow) => overrides[repo.id] ?? repo.autoReview;
  const autoCount = repositories.filter((r) => r.enabled && autoOf(r)).length;

  const toggle = async (repo: RepositoryRow, next: boolean) => {
    setOverrides((prev) => ({ ...prev, [repo.id]: next }));
    const ok = await updateReviewSettings([{ repoId: repo.id, autoReview: next }]).catch(() => false);
    setOverrides((prev) => {
      const rest = { ...prev };
      delete rest[repo.id];
      return rest;
    });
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
      <div className="flex items-end justify-between gap-4">
        <ViewHeader
          title="Repositories"
          description="Choose the time budget for each review stage. Changes apply to future reviews."
        />
        <div className="mb-0.5 flex shrink-0 items-center gap-3">
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {repositories.length} repos · {autoCount} auto-review
          </span>
          {mode === "live" ? (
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
          ) : null}
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <Table className="text-[13px]">
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="h-9 pl-4 text-[11px] font-medium tracking-wide uppercase">Repository</TableHead>
              <TableHead className="h-9 text-[11px] font-medium tracking-wide uppercase">Branch</TableHead>
              <TableHead className="h-9 text-right text-[11px] font-medium tracking-wide uppercase">Budget</TableHead>
              <TableHead className="h-9 text-[11px] font-medium tracking-wide uppercase">Last review</TableHead>
              <TableHead className="h-9 text-[11px] font-medium tracking-wide uppercase">Auto-review</TableHead>
              <TableHead className="h-9 pr-4">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} className="py-8 text-center text-muted-foreground">
                  Loading repositories…
                </TableCell>
              </TableRow>
            ) : sorted.length === 0 ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={6} className="py-10 text-center text-muted-foreground">
                  {mode === "live"
                    ? "No repositories yet. Install the Prunae GitHub App on a repository to connect it."
                    : "No repositories in this workspace."}
                </TableCell>
              </TableRow>
            ) : (
              sorted.map((repo) => {
                const latest = latestByRepo.get(repo.id);
                const auto = autoOf(repo);
                return (
                  <TableRow key={repo.id} className={cn(!repo.enabled && "text-muted-foreground")}>
                    <TableCell className="pl-4">
                      <div className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            !repo.enabled ? "bg-muted-foreground/40" : auto ? "bg-success" : "bg-muted-foreground/60",
                          )}
                        />
                        <span className="font-mono text-[12.5px]">
                          <span className="text-muted-foreground">{repo.owner}/</span>
                          <span className={cn(repo.enabled && "text-foreground")}>{repo.name}</span>
                        </span>
                        {!repo.enabled ? <Tag>not installed</Tag> : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <span className="inline-flex items-center gap-1 font-mono text-[11.5px] text-muted-foreground">
                        <GitBranch className="size-3" aria-hidden="true" />
                        {repo.defaultBranch}
                      </span>
                    </TableCell>
                    <TableCell className="text-right font-mono text-[12px] tabular-nums">
                      {/* A new persisted budget clears the pending selection. */}
                      <ReviewBudget key={repo.timeBudgetSeconds} repo={repo} />
                    </TableCell>
                    <TableCell>
                      {latest ? (
                        <span className="inline-flex items-center gap-2">
                          <ReviewStateBadge review={latest} />
                          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                            {isRunning(latest.status)
                              ? `#${latest.prNumber}`
                              : formatAgo(latest.completedAt ?? latest.startedAt, now)}
                          </span>
                        </span>
                      ) : (
                        <span className="text-[12px] text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <Switch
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
    </div>
  );
}

function ReviewBudget({ repo }: { repo: RepositoryRow }) {
  const { updateReviewSettings } = useReviewsData();
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<number | null>(null);
  const options = [...new Set([120, 300, 600, 900, repo.timeBudgetSeconds])].sort((a, b) => a - b);
  const change = async (seconds: number) => {
    setPending(seconds);
    setSaving(true);
    const saved = await updateReviewSettings([{ repoId: repo.id, timeBudgetSeconds: seconds }]).catch(() => false);
    setSaving(false);
    if (!saved) {
      setPending(null);
      toast.error(`Couldn't save the review budget for ${repo.fullName}`);
    }
  };
  return (
    <select
      className="h-7 rounded-md border border-border bg-background px-1.5 font-mono text-xs tabular-nums outline-none hover:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      aria-label={`Review budget for ${repo.fullName}`}
      value={pending ?? repo.timeBudgetSeconds}
      disabled={!repo.enabled || saving}
      onChange={(event) => void change(Number(event.target.value))}
    >
      {options.map((seconds) => (
        <option key={seconds} value={seconds}>
          {seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds}s`}
        </option>
      ))}
    </select>
  );
}
