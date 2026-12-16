/**
 * Visual PR review (Epic 8, freecorps/prunae#27).
 *
 * ```text
 * deployment_status (success, preview URL) ─► http.ts ─► visual:recordPreview (org shard)
 *     → the PR reviewed at that head SHA → visualChecks row `queued` → visual:run scheduled
 * visual:run ─► .prunae.yaml `visual.routes` (default `/`) × desktop 1440×900 + mobile 390×844
 *     → Browser Rendering snapshot (PNG → R2, console / page errors, 4xx/5xx resources) → optional vision pass
 *     → report JSON → R2 → row `completed` (or `skipped_unconfigured` without Cloudflare credentials)
 *     → a PR comment when issues were found
 * ```
 */
import { v } from "@freecorps/ember-server";
import { diffFilePath, parseUnifiedDiff } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { fromAuth, internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { emptyConfig } from "../src/checks/runner.ts";
import { bucketOf, describeError, githubForRepo, loadPrunaeConfig } from "./githubAccess";
import {
  browserRenderingConfig,
  isSafePreviewUrl,
  normalizeRoutes,
  renderVisualSummary,
  runVisualCheck,
  visualReportKey,
  type VisualCheckResult,
} from "../src/visual/browserRendering.ts";
import { getReviewRuntime } from "../src/review/runtime.ts";
import { orgKeyOfShard, putJson } from "../src/review/trace.ts";

const UI_FILE = /\.(?:tsx|jsx|vue|svelte|astro|html|css|scss|sass|less|mdx)$/i;
/** Diagnostics kept on the row (the R2 report has everything). */
const ROW_CAP = 50;

export type RecordPreviewResult =
  | { status: "scheduled"; visualCheckId: Id<"visualChecks">; prNumber: number; reviewId: Id<"reviews"> }
  | { status: "duplicate"; visualCheckId: Id<"visualChecks">; prNumber: number }
  | { status: "skipped"; reason: "unknown_repository" | "repo_disabled" | "no_pull_request" | "unsafe_url" };

/** A successful preview deployment of `headSha`: records it against the PR reviewed at that head and schedules the check. */
export const recordPreview = internalMutation({
  args: {
    githubRepoId: v.number(),
    headSha: v.string(),
    previewUrl: v.string(),
    environment: v.optional(v.string()),
    githubDeploymentId: v.optional(v.number()),
  },
  handler: (ctx, args): RecordPreviewResult => {
    if (!isSafePreviewUrl(args.previewUrl)) return { status: "skipped", reason: "unsafe_url" };
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", args.githubRepoId))
      .first();
    if (!repo) return { status: "skipped", reason: "unknown_repository" };
    if (!repo.enabled) return { status: "skipped", reason: "repo_disabled" };
    const review = ctx.db
      .query("reviews")
      .withIndex("by_repo_sha", (q) => q.eq("repoId", repo._id).eq("headSha", args.headSha))
      .collect()
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!review) return { status: "skipped", reason: "no_pull_request" };

    const existing = ctx.db
      .query("visualChecks")
      .withIndex("by_repo_sha", (q) => q.eq("repoId", repo._id).eq("headSha", args.headSha))
      .collect()
      .find((c) => c.previewUrl === args.previewUrl && c.status !== "failed");
    if (existing) return { status: "duplicate", visualCheckId: existing._id, prNumber: existing.prNumber };

    const visualCheckId = ctx.db.insert("visualChecks", {
      repoId: repo._id,
      prNumber: review.prNumber,
      reviewId: review._id,
      headSha: args.headSha,
      previewUrl: args.previewUrl,
      ...(args.environment !== undefined ? { environment: args.environment.slice(0, 200) } : {}),
      ...(args.githubDeploymentId !== undefined ? { githubDeploymentId: args.githubDeploymentId } : {}),
      status: "queued",
      routes: [],
      screenshots: [],
      consoleErrors: [],
      pageErrors: [],
      networkFailures: [],
      issueCount: 0,
      createdAt: ctx.now,
    });
    ctx.scheduler.runAfter(0, internal.visual.run, { visualCheckId });
    return { status: "scheduled", visualCheckId, prNumber: review.prNumber, reviewId: review._id };
  },
});

export const runContext = internalQuery({
  args: { visualCheckId: v.id("visualChecks") },
  handler: (ctx, { visualCheckId }) => {
    const check = ctx.db.get(visualCheckId);
    if (!check) return null;
    const repo = ctx.db.get(check.repoId);
    if (!repo) return null;
    const review = check.reviewId !== undefined ? ctx.db.get(check.reviewId) : null;
    return { check, repo, review };
  },
});

export const markRunning = internalMutation({
  args: { visualCheckId: v.id("visualChecks") },
  handler: (ctx, { visualCheckId }) => {
    const check = ctx.db.get(visualCheckId);
    if (!check || check.status !== "queued") return false;
    ctx.db.patch(visualCheckId, { status: "running", startedAt: ctx.now });
    return true;
  },
});

const vIssue = v.object({ viewport: v.string(), route: v.string(), message: v.string() });

export const recordResult = internalMutation({
  args: {
    visualCheckId: v.id("visualChecks"),
    status: v.union(v.literal("completed"), v.literal("failed"), v.literal("skipped_unconfigured")),
    routes: v.array(v.string()),
    screenshots: v.array(
      v.object({ viewport: v.string(), route: v.string(), r2Key: v.string(), width: v.number(), height: v.number(), bytes: v.number() }),
    ),
    consoleErrors: v.array(vIssue),
    pageErrors: v.array(vIssue),
    networkFailures: v.array(
      v.object({ viewport: v.string(), route: v.string(), url: v.string(), status: v.number(), method: v.optional(v.string()) }),
    ),
    issueCount: v.number(),
    visionSummary: v.optional(v.string()),
    r2ReportKey: v.optional(v.string()),
    githubCommentId: v.optional(v.number()),
    error: v.optional(v.string()),
  },
  handler: (ctx, { visualCheckId, ...result }) => {
    if (!ctx.db.get(visualCheckId)) return;
    ctx.db.patch(visualCheckId, {
      ...result,
      screenshots: result.screenshots.slice(0, ROW_CAP),
      consoleErrors: result.consoleErrors.slice(0, ROW_CAP),
      pageErrors: result.pageErrors.slice(0, ROW_CAP),
      networkFailures: result.networkFailures.slice(0, ROW_CAP),
      completedAt: ctx.now,
    });
  },
});

export interface VisualRunSummary {
  status: "completed" | "failed" | "skipped_unconfigured" | "missing" | "skipped";
  issueCount?: number;
  screenshots?: number;
  commented?: boolean;
  error?: string;
}

/** Runs one visual check (scheduled by `recordPreview`). Never throws: problems are recorded on the row. */
export const run = internalAction({
  args: { visualCheckId: v.id("visualChecks") },
  handler: async (ctx, { visualCheckId }): Promise<VisualRunSummary> => {
    const context = await ctx.runQuery(internal.visual.runContext, { visualCheckId });
    if (!context) return { status: "missing" };
    if (!(await ctx.runMutation(internal.visual.markRunning, { visualCheckId }))) return { status: "skipped" };
    const { check, repo, review } = context;
    const empty = { routes: [] as string[], screenshots: [], consoleErrors: [], pageErrors: [], networkFailures: [], issueCount: 0 };
    const runtime = getReviewRuntime();
    const config = runtime.browserRendering !== undefined ? runtime.browserRendering : browserRenderingConfig(ctx.env);
    if (!config) {
      await ctx.runMutation(internal.visual.recordResult, {
        visualCheckId,
        status: "skipped_unconfigured",
        ...empty,
        error: "Cloudflare Browser Rendering is not configured (CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN)",
      });
      return { status: "skipped_unconfigured" };
    }
    const bucket = bucketOf(ctx);
    if (!bucket) {
      await ctx.runMutation(internal.visual.recordResult, { visualCheckId, status: "failed", ...empty, error: "the EMBER_FILES R2 bucket is not bound" });
      return { status: "failed", error: "no_r2_bucket" };
    }

    try {
      const github = await githubForRepo(ctx, repo);
      const prunae = review ? await loadPrunaeConfig(bucket, github, repo, review.baseSha) : emptyConfig();
      let changedFiles: string[] = [];
      if (review?.r2DiffKey) {
        const diff = await bucket.get(review.r2DiffKey);
        if (diff) changedFiles = parseUnifiedDiff(await diff.text()).map(diffFilePath).filter((p) => UI_FILE.test(p));
      }
      const org = orgKeyOfShard(ctx.shard);
      const result: VisualCheckResult = await runVisualCheck(
        {
          org,
          repo: repo.fullName,
          prNumber: check.prNumber,
          headSha: check.headSha,
          previewUrl: check.previewUrl,
          routes: normalizeRoutes(prunae.visual?.routes),
          changedFiles,
          vision: prunae.visual?.vision === true,
        },
        { config, ...(runtime.cloudflareFetch ? { fetch: runtime.cloudflareFetch } : {}), bucket },
      );
      if (result.status === "skipped_unconfigured") {
        await ctx.runMutation(internal.visual.recordResult, { visualCheckId, status: "skipped_unconfigured", ...empty, error: result.reason });
        return { status: "skipped_unconfigured" };
      }
      const reportKey = visualReportKey(org, repo.fullName, check.prNumber, check.headSha);
      await putJson(bucket, reportKey, { version: 1, visualCheckId, previewUrl: check.previewUrl, headSha: check.headSha, ...result });

      let githubCommentId: number | undefined;
      if (result.issueCount > 0 && github?.createIssueComment) {
        try {
          const posted = await github.createIssueComment(repo.owner, repo.name, check.prNumber, renderVisualSummary(result, check.previewUrl));
          githubCommentId = posted.id;
        } catch (error) {
          console.warn(`prunae: visual summary for ${repo.fullName}#${check.prNumber} not posted: ${describeError(error)}`);
        }
      }
      const failures = result.failures.map((f) => ({ ...f, message: `not rendered: ${f.message}` }));
      await ctx.runMutation(internal.visual.recordResult, {
        visualCheckId,
        status: "completed",
        routes: result.routes,
        screenshots: result.screenshots,
        consoleErrors: result.consoleErrors,
        pageErrors: [...result.pageErrors, ...failures],
        networkFailures: result.networkFailures.map((n) => ({
          viewport: n.viewport,
          route: n.route,
          url: n.url.slice(0, 2_000),
          status: n.status,
          ...(n.method !== undefined ? { method: n.method } : {}),
        })),
        issueCount: result.issueCount,
        ...(result.visionSummary !== undefined ? { visionSummary: result.visionSummary } : {}),
        r2ReportKey: reportKey,
        ...(githubCommentId !== undefined ? { githubCommentId } : {}),
      });
      return { status: "completed", issueCount: result.issueCount, screenshots: result.screenshots.length, commented: githubCommentId !== undefined };
    } catch (error) {
      const message = describeError(error);
      await ctx.runMutation(internal.visual.recordResult, { visualCheckId, status: "failed", ...empty, error: message });
      return { status: "failed", error: message };
    }
  },
});

/** Visual checks of a review (newest first). */
export const listByReview = query({
  shard: { org: fromAuth("org") },
  args: { reviewId: v.id("reviews") },
  handler: (ctx, { reviewId }) =>
    ctx.db
      .query("visualChecks")
      .withIndex("by_review", (q) => q.eq("reviewId", reviewId))
      .collect()
      .sort((a, b) => b.createdAt - a.createdAt),
});

/** Visual checks of a pull request across its heads (newest first). */
export const listByPullRequest = query({
  shard: { org: fromAuth("org") },
  args: { repoId: v.id("repositories"), prNumber: v.number() },
  handler: (ctx, { repoId, prNumber }) =>
    ctx.db
      .query("visualChecks")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
      .collect()
      .sort((a, b) => b.createdAt - a.createdAt),
});
