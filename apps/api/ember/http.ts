import { correctionLink } from "../src/quality/corrections.ts";
import { httpRouter } from "@freecorps/ember-server";
import { checkLocalDiff, LOCAL_DIFF_MAX_BYTES } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { httpAction, type ActionCtx } from "./_generated/server";
import type { AutofixRequestResult } from "./autofix";
import type { ChatHandleResult } from "./chat";
import type { ThreadSyncResult } from "./findings";
import { githubForRepo, writeAccess, type WriteAccess } from "./githubAccess";
import { localDiffKey, localResultKey, sha256Hex } from "./localReviews";
import type { WebhookEnqueueSkipReason } from "./reviews";
import type { RecordPreviewResult } from "./visual";
import { getGitHubAppAuth, GitHubAuthError } from "../src/github/auth.ts";
import { createInstallationClient, GitHubApiError } from "../src/github/client.ts";
import { isPrunaeBot, parsePrunaeMention, type PrunaeCommand } from "../src/github/mentions.ts";
import { badgeFor, renderBadge, type BadgeState } from "../src/badges/svg.ts";
import type { SnapshotCache } from "../src/context/snapshotCache.ts";
import { verifyGitHubSignature } from "../src/github/signature.ts";
import { handleMcpBody, MCP_PROTOCOL_VERSION, type McpToolHost } from "../src/mcp/server.ts";
import { orgKeyOfShard } from "../src/review/trace.ts";

const http = httpRouter();

/** The R2 bucket type, named through `SnapshotCache` so codegen does not need the Workers types. */
type Bucket = ConstructorParameters<typeof SnapshotCache>[0]["bucket"];

/** The global directory shard: installations, repository routes, webhook deliveries. */
const GLOBAL_SHARD = "global:main";
/** Tenant shard of an organization / user account. */
const orgShard = (orgShardKey: string) => `org:${orgShardKey}`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Payload readers: GitHub JSON is `unknown` until narrowed field by field.
// ---------------------------------------------------------------------------------------------------------------

type Json = { readonly [key: string]: unknown };

function obj(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}
function str(o: Json | null, key: string): string | null {
  const value = o?.[key];
  return typeof value === "string" ? value : null;
}
function num(o: Json | null, key: string): number | null {
  const value = o?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function login(o: Json | null, key: string): string | null {
  return str(obj(o?.[key]), "login");
}

type RepoRef = { githubRepoId: number; fullName: string };

function repoRefs(value: unknown): RepoRef[] {
  if (!Array.isArray(value)) return [];
  const refs: RepoRef[] = [];
  for (const item of value) {
    const o = obj(item);
    const githubRepoId = num(o, "id");
    const fullName = str(o, "full_name");
    if (githubRepoId !== null && fullName) refs.push({ githubRepoId, fullName });
  }
  return refs;
}

type InstallationInfo = {
  githubInstallationId: number;
  accountLogin: string;
  accountType: "Organization" | "User";
  suspended: boolean;
};

function installationInfo(payload: Json): InstallationInfo | null {
  const installation = obj(payload.installation);
  const account = obj(installation?.account);
  const githubInstallationId = num(installation, "id");
  const accountLogin = str(account, "login");
  if (githubInstallationId === null || !accountLogin) return null;
  return {
    githubInstallationId,
    accountLogin,
    accountType: str(account, "type") === "User" ? "User" : "Organization",
    suspended: installation?.suspended_at !== null && installation?.suspended_at !== undefined,
  };
}

/** `repository` + `installation` of a repository-scoped event. */
type RepoContext = { githubRepoId: number; fullName: string; defaultBranch: string | null; installationId: number | null };

function repoContext(payload: Json): RepoContext | null {
  const repository = obj(payload.repository);
  const githubRepoId = num(repository, "id");
  const fullName = str(repository, "full_name");
  if (githubRepoId === null || !fullName) return null;
  return {
    githubRepoId,
    fullName,
    defaultBranch: str(repository, "default_branch"),
    installationId: num(obj(payload.installation), "id"),
  };
}

type PullRequestInfo = {
  number: number;
  title: string;
  author: string;
  baseSha: string;
  headSha: string;
  draft: boolean;
  /** Closed or merged. */
  closed: boolean;
};

function pullRequestInfo(value: unknown): PullRequestInfo | null {
  const pr = obj(value);
  const number = num(pr, "number");
  const headSha = str(obj(pr?.head), "sha");
  const baseSha = str(obj(pr?.base), "sha");
  if (number === null || !headSha || !baseSha) return null;
  return {
    number,
    title: str(pr, "title") ?? "",
    author: login(pr, "user") ?? "unknown",
    baseSha,
    headSha,
    draft: pr?.draft === true,
    closed: str(pr, "state") === "closed",
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Dispatch results (returned in the webhook response body; useful for tests and delivery logs)
// ---------------------------------------------------------------------------------------------------------------

export type ReviewSkipReason =
  | WebhookEnqueueSkipReason
  | "unknown_repository"
  | "installation_suspended"
  | "pr_metadata_unavailable"
  | "pr_closed";

export type WebhookDispatch =
  | { kind: "intent" }
  | { kind: "repository"; action: string; orgShardKey: string }
  | { kind: "ci"; status: string }
  | { kind: "corrections"; recorded: number; indexing?: true }
  | { kind: "index" }
  | { kind: "ignored"; reason: string }
  | {
      kind: "installation";
      action: string;
      orgShardKey: string;
      routed: number;
      repositoriesUpserted: number;
      repositoriesDisabled: number;
    }
  | {
      kind: "review";
      orgShardKey: string;
      prNumber: number;
      trigger: "opened" | "synchronize" | "mention";
      status: "enqueued";
      reviewId: Id<"reviews">;
      workflowId: string;
      /** In-flight reviews of older heads canceled by this push (`synchronize`). */
      superseded?: number;
    }
  | {
      kind: "review";
      orgShardKey: string | null;
      prNumber: number;
      status: "skipped";
      reason: ReviewSkipReason;
    }
  | { kind: "pull_request_closed"; orgShardKey: string; prNumber: number; canceled: number }
  | ({ kind: "visual"; orgShardKey: string; headSha: string; previewUrl: string } & RecordPreviewResult)
  | ({ kind: "autofix"; orgShardKey: string; prNumber: number; mode: "suggestion" | "branch" } & AutofixRequestResult)
  | ({ kind: "chat"; seam: "chat:handleComment"; request: ChatCommentRequest } & ChatHandleResult)
  | ({ kind: "review_thread"; orgShardKey: string; prNumber: number; resolved: boolean } & ThreadSyncResult);

/**
 * A comment that addresses Prunae: an `@prunae` mention that is not `review`, or a reply in a thread rooted at a
 * Prunae finding. Handed to the org shard's chat module (`chat:handleComment`, Epic 5 / freecorps/prunae#19).
 */
export interface ChatCommentRequest {
  orgShardKey: string;
  githubInstallationId: number;
  repository: { githubRepoId: number; fullName: string };
  prNumber: number;
  /** The PR title when the payload carries it. */
  prTitle?: string;
  source: "issue_comment" | "pull_request_review_comment";
  trigger: "mention" | "thread_reply";
  command: PrunaeCommand;
  comment: { id: number; author: string; body: string; inReplyToId: number | null; path: string | null };
  /** Set when the comment replies to a posted Prunae finding. */
  finding: { findingId: Id<"findings">; reviewId: Id<"reviews"> } | null;
  /** The commenter's write access, read for `ignore` and `resume` only. */
  access?: WriteAccess;
}

/**
 * Dispatches into `org:<orgShardKey>`: `@prunae ignore` (PR muted, or the thread's finding dismissed), reply feedback
 * on a finding, and the queued answer (chat, or whole-fix verification for a "fixed" reply) on the `llmPool` chat lane.
 */
async function handleChatComment(ctx: ActionCtx, request: ChatCommentRequest): Promise<WebhookDispatch> {
  const result = await ctx.onShard(orgShard(request.orgShardKey)).runMutation(internal.chat.handleComment, request);
  return { kind: "chat", seam: "chat:handleComment", request, ...result };
}

// ---------------------------------------------------------------------------------------------------------------
// installation / installation_repositories
// ---------------------------------------------------------------------------------------------------------------

async function onInstallation(ctx: ActionCtx, action: string, payload: Json): Promise<WebhookDispatch> {
  const info = installationInfo(payload);
  if (!info) return { kind: "ignored", reason: "malformed_payload" };
  const global = ctx.onShard(GLOBAL_SHARD);
  const listed = repoRefs(payload.repositories);

  if (action === "deleted") {
    const removed = await global.runMutation(internal.installations.removeInstallation, {
      githubInstallationId: info.githubInstallationId,
      accountLogin: info.accountLogin,
    });
    const githubRepoIds = [...new Set([...removed.githubRepoIds, ...listed.map((r) => r.githubRepoId)])];
    const { disabled } = await ctx
      .onShard(orgShard(removed.orgShardKey))
      .runMutation(internal.repos.disableByGithubIds, { githubRepoIds });
    return {
      kind: "installation",
      action,
      orgShardKey: removed.orgShardKey,
      routed: 0,
      repositoriesUpserted: 0,
      repositoriesDisabled: disabled,
    };
  }

  if (action !== "created" && action !== "suspend" && action !== "unsuspend" && action !== "new_permissions_accepted") {
    return { kind: "ignored", reason: `unhandled_action:${action}` };
  }

  const suspended = action === "suspend" ? true : action === "unsuspend" ? false : info.suspended;
  const { orgShardKey, routed } = await global.runMutation(internal.installations.syncInstallation, {
    ...info,
    suspended,
    repositories: listed,
  });
  // Only a new installation (re-)enables its repositories; suspend/unsuspend keep dashboard settings untouched
  // (the installation's `suspended` flag gates reviews instead).
  const { upserted } =
    action === "created" && listed.length > 0
      ? await ctx.onShard(orgShard(orgShardKey)).runMutation(internal.repos.syncInstalled, { repositories: listed })
      : { upserted: 0 };
  return { kind: "installation", action, orgShardKey, routed, repositoriesUpserted: upserted, repositoriesDisabled: 0 };
}

async function onInstallationRepositories(ctx: ActionCtx, action: string, payload: Json): Promise<WebhookDispatch> {
  if (action !== "added" && action !== "removed") return { kind: "ignored", reason: `unhandled_action:${action}` };
  const info = installationInfo(payload);
  if (!info) return { kind: "ignored", reason: "malformed_payload" };

  const added = repoRefs(payload.repositories_added);
  const removed = repoRefs(payload.repositories_removed);
  const { orgShardKey } = await ctx.onShard(GLOBAL_SHARD).runMutation(internal.installations.syncInstallationRepos, {
    githubInstallationId: info.githubInstallationId,
    accountLogin: info.accountLogin,
    accountType: info.accountType,
    added,
    removed,
  });

  const org = ctx.onShard(orgShard(orgShardKey));
  const { upserted } =
    added.length > 0 ? await org.runMutation(internal.repos.syncInstalled, { repositories: added }) : { upserted: 0 };
  const { disabled } =
    removed.length > 0
      ? await org.runMutation(internal.repos.disableByGithubIds, { githubRepoIds: removed.map((r) => r.githubRepoId) })
      : { disabled: 0 };
  return {
    kind: "installation",
    action,
    orgShardKey,
    routed: added.length,
    repositoriesUpserted: upserted,
    repositoriesDisabled: disabled,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// pull_request
// ---------------------------------------------------------------------------------------------------------------

type Route = { orgShardKey: string; githubInstallationId: number; suspended: boolean };

/**
 * Where a repository's events go. A repository without a route under its current name (created after an "all
 * repositories" install, renamed or transferred) gets one here, because everything that runs after the webhook finds
 * its GitHub access through the directory. The tenant row is renamed first: a failure in between is retried with the
 * redelivery.
 */
async function resolveRoute(ctx: ActionCtx, repo: RepoContext): Promise<Route | null> {
  const global = ctx.onShard(GLOBAL_SHARD);
  const { githubRepoId, fullName } = repo;
  const route = await global.runQuery(internal.installations.resolveRepository, {
    fullName,
    githubRepoId,
    ...(repo.installationId !== null ? { githubInstallationId: repo.installationId } : {}),
  });
  if (route?.source !== "installation") return route;
  const { orgShardKey, githubInstallationId } = route;
  await ctx.onShard(orgShard(orgShardKey)).runMutation(internal.repos.syncName, { githubRepoId, fullName });
  const { replaced } = await global.runMutation(internal.installations.upsertRepoRoute, { fullName, githubRepoId, githubInstallationId, orgShardKey });
  // Transferred to another organization: its previous one no longer has access.
  for (const previous of new Set(replaced)) {
    if (previous !== orgShardKey) await ctx.onShard(orgShard(previous)).runMutation(internal.repos.disableByGithubIds, { githubRepoIds: [githubRepoId] });
  }
  return route;
}

async function enqueueReview(
  ctx: ActionCtx,
  route: Route,
  repo: RepoContext,
  pr: PullRequestInfo,
  trigger: "opened" | "synchronize" | "mention",
  rest = false,
  ready = false,
): Promise<WebhookDispatch> {
  const result = await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.reviews.enqueueFromWebhook, {
    githubRepoId: repo.githubRepoId,
    fullName: repo.fullName,
    ...(repo.defaultBranch ? { defaultBranch: repo.defaultBranch } : {}),
    prNumber: pr.number,
    prTitle: pr.title,
    prAuthor: pr.author,
    baseSha: pr.baseSha,
    headSha: pr.headSha,
    ...(rest ? { rest: true } : {}),
    ...(pr.draft ? { draft: true } : {}),
    ...(ready ? { ready: true } : {}),
    trigger,
  });
  if (result.status === "skipped" && result.reason === "draft") return { kind: "ignored", reason: "draft" };
  if (result.status === "skipped") {
    return { kind: "review", orgShardKey: route.orgShardKey, prNumber: pr.number, status: "skipped", reason: result.reason };
  }
  return {
    kind: "review",
    orgShardKey: route.orgShardKey,
    prNumber: pr.number,
    trigger,
    status: "enqueued",
    reviewId: result.reviewId,
    workflowId: result.workflowId,
    ...(result.superseded > 0 ? { superseded: result.superseded } : {}),
  };
}

const PR_TRIGGERS: Readonly<Record<string, "opened" | "synchronize">> = {
  opened: "opened",
  reopened: "opened",
  ready_for_review: "opened",
  synchronize: "synchronize",
};

async function onPullRequest(ctx: ActionCtx, action: string, payload: Json): Promise<WebhookDispatch> {
  const trigger = PR_TRIGGERS[action];
  if (!trigger && action !== "closed") return { kind: "ignored", reason: `unhandled_action:${action}` };

  const repo = repoContext(payload);
  const pr = pullRequestInfo(payload.pull_request);
  if (!repo || !pr) return { kind: "ignored", reason: "malformed_payload" };
  if (isPrunaeBot(login(payload, "sender")) || isPrunaeBot(pr.author)) {
    return { kind: "ignored", reason: "self_triggered" };
  }

  const route = await resolveRoute(ctx, repo);
  if (!route) {
    return { kind: "review", orgShardKey: null, prNumber: pr.number, status: "skipped", reason: "unknown_repository" };
  }

  if (!trigger) {
    const { canceled } = await ctx
      .onShard(orgShard(route.orgShardKey))
      .runMutation(internal.reviews.cancelActiveForPullRequest, { githubRepoId: repo.githubRepoId, prNumber: pr.number });
    // A merged PR Prunae reviewed gets a peer-recall job (Quality Lab); it never affects the delivery.
    if (obj(payload.pull_request)?.merged === true) {
      try {
        const raw = obj(payload.pull_request);
        const sha = str(raw, "merge_commit_sha");
        const main = repo.defaultBranch && str(obj(raw?.base), "ref") === repo.defaultBranch;
        const tenant = ctx.onShard(orgShard(route.orgShardKey));
        await tenant.runMutation(internal.quality.schedulePeerRecall, {
          githubRepoId: repo.githubRepoId, prNumber: pr.number,
          ...(main && sha && !route.suspended ? { mergeCommitSha: sha, headSha: pr.headSha } : {}),
        });
        const link = main && sha && !route.suspended && correctionLink(str(raw, "body") ?? "", sha);
        if (link) await tenant.runMutation(internal.quality.recordCorrections, { githubRepoId: repo.githubRepoId, links: [link] });
      } catch (error) {
        console.warn(`prunae: peer recall for #${pr.number} not scheduled: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { kind: "pull_request_closed", orgShardKey: route.orgShardKey, prNumber: pr.number, canceled };
  }

  if (route.suspended) {
    return {
      kind: "review",
      orgShardKey: route.orgShardKey,
      prNumber: pr.number,
      status: "skipped",
      reason: "installation_suspended",
    };
  }
  // Unless the org reviews drafts, they wait until they are marked ready (`ready_for_review`).
  const ready = action === "ready_for_review";
  return enqueueReview(ctx, route, repo, { ...pr, draft: pr.draft && !ready }, trigger, false, ready);
}

// ---------------------------------------------------------------------------------------------------------------
// issue_comment / pull_request_review_comment
// ---------------------------------------------------------------------------------------------------------------

/**
 * `issue_comment` payloads carry no head/base SHA, so `@prunae review` there reads the PR from GitHub with the App's
 * installation token. `null` when the App credentials are not configured or GitHub refuses.
 */
async function fetchPullRequest(
  ctx: ActionCtx,
  route: Route,
  repo: RepoContext,
  prNumber: number,
): Promise<PullRequestInfo | null> {
  const [owner, name] = repo.fullName.split("/");
  if (!owner || !name) return null;
  try {
    const auth = getGitHubAppAuth({
      ...(ctx.env.GITHUB_APP_ID !== undefined ? { GITHUB_APP_ID: ctx.env.GITHUB_APP_ID } : {}),
      ...(ctx.env.GITHUB_APP_PRIVATE_KEY !== undefined ? { GITHUB_APP_PRIVATE_KEY: ctx.env.GITHUB_APP_PRIVATE_KEY } : {}),
    });
    const pr = await createInstallationClient(auth, route.githubInstallationId).getPullRequest(owner, name, prNumber);
    return {
      number: pr.number,
      title: pr.title,
      author: pr.author?.login ?? "unknown",
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
      draft: pr.draft,
      closed: pr.state === "closed",
    };
  } catch (error) {
    if (error instanceof GitHubAuthError || error instanceof GitHubApiError) {
      console.warn(`prunae: PR metadata unavailable for ${repo.fullName}#${prNumber}: ${error.name}`);
      return null;
    }
    throw error;
  }
}

async function onComment(
  ctx: ActionCtx,
  source: "issue_comment" | "pull_request_review_comment",
  action: string,
  payload: Json,
): Promise<WebhookDispatch> {
  if (action !== "created") return { kind: "ignored", reason: `unhandled_action:${action}` };

  const comment = obj(payload.comment);
  const commentId = num(comment, "id");
  const body = str(comment, "body") ?? "";
  const author = login(comment, "user");
  const repo = repoContext(payload);
  if (commentId === null || !author || !repo) return { kind: "ignored", reason: "malformed_payload" };
  if (isPrunaeBot(author) || isPrunaeBot(login(payload, "sender"))) return { kind: "ignored", reason: "self_triggered" };

  // issue_comment fires for issues too; only PR conversations matter. Review comments always belong to a PR.
  let prNumber: number | null;
  let prTitle: string | null = null;
  let pr: PullRequestInfo | null = null;
  if (source === "issue_comment") {
    const issue = obj(payload.issue);
    if (!obj(issue?.pull_request)) return { kind: "ignored", reason: "not_a_pull_request" };
    prNumber = num(issue, "number");
    prTitle = str(issue, "title");
  } else {
    pr = pullRequestInfo(payload.pull_request);
    prNumber = pr?.number ?? null;
  }
  if (prNumber === null) return { kind: "ignored", reason: "malformed_payload" };

  const inReplyToId = num(comment, "in_reply_to_id");
  const command = parsePrunaeMention(body);
  if (!command && inReplyToId === null) return { kind: "ignored", reason: "no_mention" };

  const route = await resolveRoute(ctx, repo);
  if (!route) return { kind: "review", orgShardKey: null, prNumber, status: "skipped", reason: "unknown_repository" };
  if (route.suspended) {
    return { kind: "review", orgShardKey: route.orgShardKey, prNumber, status: "skipped", reason: "installation_suspended" };
  }

  if (command?.kind === "review") {
    const target = pr ?? (await fetchPullRequest(ctx, route, repo, prNumber));
    if (!target) {
      return { kind: "review", orgShardKey: route.orgShardKey, prNumber, status: "skipped", reason: "pr_metadata_unavailable" };
    }
    if (target.closed) {
      return { kind: "review", orgShardKey: route.orgShardKey, prNumber, status: "skipped", reason: "pr_closed" };
    }
    return enqueueReview(ctx, route, repo, target, "mention", command.rest);
  }

  // A reply without a mention only matters inside a thread rooted at a Prunae finding.
  // (`@prunae fix` uses the same lookup: inside a finding's thread it fixes that finding.)
  const finding =
    inReplyToId === null
      ? null
      : await ctx.onShard(orgShard(route.orgShardKey)).runQuery(internal.reviews.findPostedFinding, {
          githubRepoId: repo.githubRepoId,
          prNumber,
          githubCommentId: inReplyToId,
        });
  if (!command && !finding) return { kind: "ignored", reason: "no_mention" };

  if (command?.kind === "fix") {
    const result = await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.autofix.request, {
      repository: { githubRepoId: repo.githubRepoId, fullName: repo.fullName },
      prNumber,
      mode: command.mode,
      instruction: command.instruction,
      requestedBy: author,
      triggerCommentId: commentId,
      triggerSource: source,
      ...(finding ? { findingId: finding.findingId } : {}),
    });
    return { kind: "autofix", orgShardKey: route.orgShardKey, prNumber, mode: command.mode, ...result };
  }

  // `ignore` and `resume` decide what Prunae reports for everyone, so they need write access.
  let access: WriteAccess | undefined;
  if (command?.kind === "ignore" || command?.kind === "resume") {
    const [owner = "", name = ""] = repo.fullName.split("/");
    const target = { owner, name, fullName: repo.fullName };
    access = await writeAccess(await githubForRepo(ctx, target), target, author);
  }

  return handleChatComment(ctx, {
    ...(access !== undefined ? { access } : {}),
    orgShardKey: route.orgShardKey,
    githubInstallationId: route.githubInstallationId,
    repository: { githubRepoId: repo.githubRepoId, fullName: repo.fullName },
    prNumber,
    ...((pr?.title || prTitle) ? { prTitle: pr?.title || prTitle || "" } : {}),
    source,
    trigger: command ? "mention" : "thread_reply",
    command: command ?? { kind: "chat", instruction: body.trim() },
    comment: { id: commentId, author, body, inReplyToId, path: str(comment, "path") },
    finding: finding ? { findingId: finding.findingId, reviewId: finding.reviewId } : null,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// pull_request_review_thread (a maintainer resolved or reopened a review thread)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Resolving a thread on GitHub closes the Prunae findings posted as its comments, so later rounds stop carrying
 * them as "still open" and the check run stops failing on them. Unresolving reopens what this sync closed.
 * Subscribe the GitHub App to **Pull request review thread** events.
 */
async function onReviewThread(ctx: ActionCtx, action: string, payload: Json): Promise<WebhookDispatch> {
  if (action !== "resolved" && action !== "unresolved") return { kind: "ignored", reason: `unhandled_action:${action}` };
  const repo = repoContext(payload);
  const prNumber = num(obj(payload.pull_request), "number");
  const comments = obj(payload.thread)?.comments;
  if (!repo || prNumber === null || !Array.isArray(comments)) return { kind: "ignored", reason: "malformed_payload" };
  const commentIds = comments.flatMap((c) => {
    const id = num(obj(c), "id");
    return id === null ? [] : [id];
  });
  if (commentIds.length === 0) return { kind: "ignored", reason: "no_comments" };
  const route = await resolveRoute(ctx, repo);
  if (!route) return { kind: "ignored", reason: "unknown_repository" };
  if (route.suspended) return { kind: "ignored", reason: "installation_suspended" };
  const result = await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.findings.syncThreadResolution, {
    githubRepoId: repo.githubRepoId,
    prNumber,
    commentIds: commentIds.slice(0, 200),
    resolved: action === "resolved",
  });
  return { kind: "review_thread", orgShardKey: route.orgShardKey, prNumber, resolved: action === "resolved", ...result };
}

// ---------------------------------------------------------------------------------------------------------------
// deployment_status (visual PR review on preview deployments)
// ---------------------------------------------------------------------------------------------------------------

/** A workflow run or job on GitHub (GitHub Actions reports its log as the deployment's target). */
const GITHUB_RUN_URL = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/(?:actions\/runs|runs|commit\/[^/]+\/checks)\/\d+/i;

/** The deployed site: `environment_url`, else a `target_url` that is not the deployment's own log. */
function deployedUrl(status: Json, deployment: Json): string | null {
  const target = str(status, "target_url");
  const site = target && target !== str(status, "log_url") ? target : null;
  return [str(status, "environment_url"), site, str(obj(deployment.payload), "web_url")].find((url) => url && !GITHUB_RUN_URL.test(url)) ?? null;
}

const PRODUCTION_ENVIRONMENT = /^(?:prod|production|live|main)$/i;

/**
 * A successful deployment of a commit with a preview URL (Cloudflare Pages, Vercel, Netlify …): recorded against the
 * PR reviewed at that head SHA, and a Browser Rendering visual check is scheduled on the org shard.
 */
async function onDeploymentStatus(ctx: ActionCtx, action: string, payload: Json): Promise<WebhookDispatch> {
  if (action !== "created" && action !== "") return { kind: "ignored", reason: `unhandled_action:${action}` };
  const status = obj(payload.deployment_status);
  const deployment = obj(payload.deployment);
  const repo = repoContext(payload);
  const state = str(status, "state");
  if (!status || !deployment || !repo) return { kind: "ignored", reason: "malformed_payload" };
  if (state !== "success") return { kind: "ignored", reason: `deployment_state:${state ?? "unknown"}` };
  const headSha = str(deployment, "sha");
  if (!headSha || !/^[0-9a-f]{7,64}$/i.test(headSha)) return { kind: "ignored", reason: "malformed_payload" };
  const environment = str(status, "environment") ?? str(deployment, "environment");
  if (deployment.production_environment === true || (environment !== null && PRODUCTION_ENVIRONMENT.test(environment))) {
    return { kind: "ignored", reason: "production_deployment" };
  }
  const previewUrl = deployedUrl(status, deployment);
  if (!previewUrl) return { kind: "ignored", reason: "no_preview_url" };

  const route = await resolveRoute(ctx, repo);
  if (!route) return { kind: "ignored", reason: "unknown_repository" };
  if (route.suspended) return { kind: "ignored", reason: "installation_suspended" };
  const deploymentId = num(deployment, "id");
  const result = await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.visual.recordPreview, {
    githubRepoId: repo.githubRepoId,
    headSha,
    previewUrl,
    ...(environment !== null ? { environment } : {}),
    ...(deploymentId !== null ? { githubDeploymentId: deploymentId } : {}),
  });
  return { kind: "visual", orgShardKey: route.orgShardKey, headSha, previewUrl, ...result };
}

function positiveId(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value > 0;
}

async function onWorkflowRun(ctx: ActionCtx, action: string, payload: Json): Promise<WebhookDispatch> {
  const repo = repoContext(payload);
  const run = obj(payload.workflow_run);
  const prs = run?.pull_requests;
  const pr = Array.isArray(prs) && prs.length === 1 ? obj(prs[0]) : null;
  const prNumber = num(pr, "number");
  const headSha = str(run, "head_sha");
  const runId = num(run, "id");
  const workflowId = num(run, "workflow_id");
  const attempt = num(run, "run_attempt");
  const conclusion = str(run, "conclusion");
  if (action !== "completed" || run?.event !== "pull_request" || !repo || !positiveId(repo.installationId)
    || !positiveId(prNumber) || !positiveId(runId) || !positiveId(workflowId) || !positiveId(attempt)
    || !headSha || !/^[a-f0-9]{40}$/.test(headSha) || str(obj(pr?.head), "sha") !== headSha
    || num(obj(obj(pr?.base)?.repo), "id") !== repo.githubRepoId
    || (conclusion !== "failure" && conclusion !== "success" && conclusion !== "timed_out" && conclusion !== "startup_failure")) {
    return { kind: "ignored", reason: "unmatched_workflow_run" };
  }
  const route = await resolveRoute(ctx, repo);
  if (!route || route.suspended || route.githubInstallationId !== repo.installationId) {
    return { kind: "ignored", reason: "inactive_installation" };
  }
  const status = await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.ci.record, {
    githubRepoId: repo.githubRepoId, fullName: repo.fullName, installationId: repo.installationId,
    prNumber, headSha, runId, workflowId, attempt, conclusion,
  });
  return { kind: "ci", status };
}

/**
 * Whether the head of a push is a correction beside the others in it, and not a merge that tells them again. GitHub is
 * asked only when the head and another commit correct the same pull request; without an answer it counts as a merge.
 */
async function isOwnCorrection(ctx: ActionCtx, fullName: string, head: string, links: readonly { original: string; sha: string }[]): Promise<boolean> {
  const own = links.find(link => link.sha === head);
  if (!own || !links.some(link => link.sha !== head && link.original === own.original)) return false;
  const [owner = "", name = ""] = fullName.split("/");
  try {
    const github = await githubForRepo(ctx, { owner, name, fullName });
    const commit = await github?.getGitCommit?.(owner, name, head);
    return commit !== undefined && commit.parents.length < 2;
  } catch {
    return false;
  }
}

async function dispatch(ctx: ActionCtx, event: string, action: string, payload: Json): Promise<WebhookDispatch> {
  if ((event === "issues" && ["edited", "deleted", "transferred"].includes(action)) ||
      (event === "pull_request" && action === "edited")) {
    const repo = repoContext(payload);
    const issue = event === "issues";
    const number = num(obj(issue ? payload.issue : payload.pull_request), "number");
    const route = repo && await resolveRoute(ctx, repo);
    if (!repo || !positiveId(number) || !route || route.suspended || route.githubInstallationId !== repo.installationId) {
      return { kind: "ignored", reason: "repository_unavailable" };
    }
    await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.intent.refresh, {
      githubRepoId: repo.githubRepoId, number, issue, ...(issue && action !== "edited" ? { removed: true } : {}),
    });
    return { kind: "intent" };
  }
  switch (event) {
    case "workflow_run":
      return onWorkflowRun(ctx, action, payload);
    case "push": {
      const repo = repoContext(payload);
      if (!repo?.defaultBranch || payload.ref !== "refs/heads/" + repo.defaultBranch || payload.deleted || !Array.isArray(payload.commits))
        return { kind: "ignored", reason: "not_default_branch" };
      const links = payload.commits.slice(-100).flatMap(raw => {
        const c = obj(raw);
        const link = correctionLink(str(c, "message") ?? "", str(c, "id") ?? "");
        return link ? [link] : [];
      }).slice(-10);
      const route = await resolveRoute(ctx, repo);
      if (!route || route.suspended) return { kind: "ignored", reason: "repository_unavailable" };
      const indexing = await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.codeIndex.pushed, { githubRepoId: repo.githubRepoId });
      if (!links.length) return indexing ? { kind: "index" } : { kind: "ignored", reason: "no_correction" };
      const head = str(payload, "after")?.toLowerCase();
      const push = head && !(await isOwnCorrection(ctx, repo.fullName, head, links)) ? { push: head } : {};
      const recorded = await ctx.onShard(orgShard(route.orgShardKey)).runMutation(internal.quality.recordCorrections, {
        githubRepoId: repo.githubRepoId, links: links.map(link => ({ ...link, ...push })),
      });
      return { kind: "corrections", recorded, ...(indexing ? { indexing } : {}) };
    }
    case "deployment_status":
      return onDeploymentStatus(ctx, action, payload);
    case "installation":
      return onInstallation(ctx, action, payload);
    case "installation_repositories":
      return onInstallationRepositories(ctx, action, payload);
    case "repository": {
      if (action !== "renamed" && action !== "transferred") return { kind: "ignored", reason: `unhandled_action:${action}` };
      const repo = repoContext(payload);
      if (!repo) return { kind: "ignored", reason: "malformed_payload" };
      // Resolving the new name moves the route and the tenant row to it.
      const route = await resolveRoute(ctx, repo);
      return route ? { kind: "repository", action, orgShardKey: route.orgShardKey } : { kind: "ignored", reason: "unknown_repository" };
    }
    case "pull_request":
      return onPullRequest(ctx, action, payload);
    case "issue_comment":
    case "pull_request_review_comment":
      return onComment(ctx, event, action, payload);
    case "pull_request_review_thread":
      return onReviewThread(ctx, action, payload);
    default:
      return { kind: "ignored", reason: `unhandled_event:${event}` };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------------------------

http.route({
  path: "/status",
  method: "GET",
  handler: httpAction(async () => json({ ok: true, service: "prunae" })),
});

// ---------------------------------------------------------------------------------------------------------------
// README badge: GET /badges/<owner>/<repo>.svg (public, edge-cached, zero LLM cost)
// ---------------------------------------------------------------------------------------------------------------

const BADGE_CACHE_CONTROL = "public, max-age=300";

function svg(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": BADGE_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
    },
  });
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

http.route({
  pathPrefix: "/badges/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const url = new URL(request.url);
    const [ownerSeg, fileSeg, ...rest] = url.pathname.slice("/badges/".length).split("/");
    const owner = ownerSeg !== undefined ? decodeSegment(ownerSeg) : null;
    const file = fileSeg !== undefined ? decodeSegment(fileSeg) : null;
    if (!owner || !file || rest.length > 0 || !file.endsWith(".svg") || file.length <= 4) {
      return json({ error: "not_found", hint: "GET /badges/<owner>/<repo>.svg" }, 404);
    }
    const fullName = `${owner}/${file.slice(0, -4)}`;
    const coverage = url.searchParams.get("coverage") === "1";
    let state: BadgeState = "unknown";
    let files: { reviewed: number; changed: number } | undefined;
    try {
      const route = await ctx.onShard(GLOBAL_SHARD).runQuery(internal.installations.resolveRepoRoute, { fullName });
      if (route) {
        const status = await ctx.onShard(orgShard(route.orgShardKey)).runQuery(internal.reviews.badgeStatus, { fullName });
        if (status) {
          state = status.state;
          if (coverage && status.filesChanged !== undefined && status.filesReviewed !== undefined) {
            files = { reviewed: status.filesReviewed, changed: status.filesChanged };
          }
        }
      }
    } catch (error) {
      console.warn(`prunae: badge for ${fullName} fell back to unknown: ${error instanceof Error ? error.name : "Error"}`);
    }
    return svg(renderBadge(badgeFor(state, fullName, files)));
  }),
});

// ---------------------------------------------------------------------------------------------------------------
// Tenant authorization for signed-in HTTP routes (/traces, /mcp)
// ---------------------------------------------------------------------------------------------------------------

const ORG_SHARD_PATTERN = /^org:[A-Za-z0-9._-]{1,100}$/;

/** The organization a request names (`?org=`, `?shard=`, then `x-prunae-org`), or null when it names none. */
function requestedOrg(request: Request): string | null {
  const url = new URL(request.url);
  const param = url.searchParams.get("org") ?? url.searchParams.get("shard") ?? request.headers.get("x-prunae-org");
  return param === null || param.trim() === "" ? null : param.trim();
}

type OrgAccess = { ok: true; shard: string } | { ok: false; reason: "no_active_organization" | "wrong_organization" };

/**
 * The only org shard the caller may reach: `org:<claims.org>`, the token's active organization (the same rule as the
 * RPC functions' `shard: { org: fromAuth("org") }`). A request that names an organization (`acme` or `org:acme`) must
 * name that one; naming none defaults to it.
 */
function callerOrgShard(identity: { claims?: { org?: unknown } }, requested: string | null): OrgAccess {
  const org = identity.claims?.org;
  if (typeof org !== "string" || org.trim() === "") return { ok: false, reason: "no_active_organization" };
  const allowed = orgShard(org);
  if (allowed === GLOBAL_SHARD || !ORG_SHARD_PATTERN.test(allowed)) return { ok: false, reason: "no_active_organization" };
  if (requested !== null) {
    const shard = requested.startsWith("org:") ? requested : orgShard(requested);
    if (shard !== allowed) return { ok: false, reason: "wrong_organization" };
  }
  return { ok: true, shard: allowed };
}

// ---------------------------------------------------------------------------------------------------------------
// Review traces: GET /traces/<reviewId>[?org=<orgShardKey>] (members of the org; the redacted R2 trace JSON)
// ---------------------------------------------------------------------------------------------------------------

http.route({
  pathPrefix: "/traces/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return json({ error: "unauthenticated" }, 401);
    const url = new URL(request.url);
    const reviewId = decodeSegment(url.pathname.slice("/traces/".length).replace(/\/+$/, ""));
    if (!reviewId || reviewId.includes("/")) {
      return json({ error: "bad_request", hint: "GET /traces/<reviewId>[?org=<orgShardKey>]" }, 400);
    }
    const access = callerOrgShard(identity, requestedOrg(request));
    if (!access.ok) return json({ error: "forbidden", reason: access.reason }, 403);
    const { shard } = access;

    let found: { r2TraceKey: string; status: string } | null;
    try {
      found = await ctx.onShard(shard).runQuery(internal.reviews.traceKeyOf, { reviewId: reviewId as Id<"reviews"> });
    } catch {
      // Not an id of this shard's `reviews` table.
      found = null;
    }
    if (!found) return json({ error: "not_found" }, 404);
    const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
    if (!bucket || typeof bucket.get !== "function") return json({ error: "storage_unavailable" }, 503);
    const object = await bucket.get(found.r2TraceKey);
    if (!object) return json({ error: "not_found" }, 404);
    return new Response(object.body, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
        "content-disposition": `attachment; filename="prunae-trace-${reviewId.replace(/[^A-Za-z0-9_-]/g, "")}.json"`,
        "x-prunae-review-status": found.status,
      },
    });
  }),
});

// ---------------------------------------------------------------------------------------------------------------
// MCP: POST /mcp[?org=<orgShardKey>] (members of the org; JSON-RPC 2.0, read-only coding-agent tools)
// ---------------------------------------------------------------------------------------------------------------

const MCP_MAX_BODY_BYTES = 256 * 1024;


http.route({
  path: "/mcp",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthenticated: send `Authorization: Bearer <token>`" } }), {
        status: 401,
        headers: { "content-type": "application/json; charset=utf-8", "www-authenticate": 'Bearer realm="prunae-mcp"' },
      });
    }
    const access = callerOrgShard(identity, requestedOrg(request));
    if (!access.ok) {
      const message =
        access.reason === "no_active_organization"
          ? "Forbidden: the token carries no active organization (org claim)"
          : "Forbidden: the requested organization is not the token's active organization";
      return json({ jsonrpc: "2.0", id: null, error: { code: -32003, message } }, 403);
    }
    const { shard } = access;
    const length = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > MCP_MAX_BODY_BYTES) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }, 413);
    const body = await request.text();
    if (body.length > MCP_MAX_BODY_BYTES) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }, 413);

    const org = ctx.onShard(shard);
    const host: McpToolHost = {
      listReviews: (args) => org.runQuery(internal.mcp.listReviews, args),
      getReview: async (args) => (await org.runQuery(internal.mcp.getReview, args)) ?? { error: "review not found" },
      listFindings: (args) => org.runQuery(internal.mcp.listFindings, args),
      listRules: (args) => org.runQuery(internal.mcp.listRules, args),
      usageSummary: () => org.runQuery(internal.mcp.usageSummary, {}),
    };
    const result = await handleMcpBody(body, host);
    const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "mcp-protocol-version": MCP_PROTOCOL_VERSION };
    if (result === null) return new Response(null, { status: 202, headers });
    return new Response(JSON.stringify(result), { status: 200, headers });
  }),
});

// The Streamable HTTP transport's optional server-to-client stream is not offered.
http.route({
  path: "/mcp",
  method: "GET",
  handler: httpAction(async () => new Response(null, { status: 405, headers: { allow: "POST" } })),
});

// ---------------------------------------------------------------------------------------------------------------
// Local reviews (localReviews.ts): POST /local-reviews/<owner>/<repo>, then GET or DELETE …/<id>
// ---------------------------------------------------------------------------------------------------------------

/** The diff with its line breaks and quotes escaped, and the base commit around it. */
const LOCAL_MAX_BODY_BYTES = LOCAL_DIFF_MAX_BYTES * 2 + 1024;
const PRIVATE_JSON = { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" };

const localJson = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...PRIVATE_JSON, ...headers } });

/**
 * The repository and token of a request, checked before its body is read. The scheme is `Token`: Ember verifies a
 * `Bearer` value as a session of its own. An unknown repository, a bad token and somebody else's all get the same 401.
 */
async function localAccess(ctx: ActionCtx, request: Request) {
  const [owner, name, id, ...rest] = new URL(request.url).pathname.slice("/local-reviews/".length).replace(/\/+$/, "").split("/").map(decodeSegment);
  const token = /^Token (prl_[A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  const refused = () => localJson({ error: "unauthorized", message: "The token is missing, expired or revoked, or has no access to this repository." }, 401, { "www-authenticate": 'Token realm="prunae-local-reviews"' });
  if (!owner || !name || rest.length > 0) return localJson({ error: "not_found" }, 404);
  if (!token) return refused();
  // Read from the directory first: a caller cannot make shards by naming organizations.
  const fullName = `${owner}/${name}`;
  const route = await ctx.onShard(GLOBAL_SHARD).runQuery(internal.installations.resolveRepoRoute, { fullName });
  if (!route) return refused();
  const shard = orgShard(route.orgShardKey);
  const access = await ctx.onShard(shard).runMutation(internal.localReviews.access, { hash: await sha256Hex(token), fullName });
  if (!access) return refused();
  return { ...access, id, shard };
}

/** The body as text, or `null` past `limit` bytes, whatever the request declares. */
async function readLimited(request: Request, limit: number): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? "0") > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

http.route({
  pathPrefix: "/local-reviews/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const access = await localAccess(ctx, request);
    if (access instanceof Response) return access;
    if (access.id) return localJson({ error: "not_found" }, 404);
    if (!access.enabled) return localJson({ error: "disabled", message: "Local reviews are off for this repository. An owner can turn them on in its review profile." }, 403);
    const tooLarge = (message: string) => localJson({ error: "too_large", message }, 413);
    const text = await readLimited(request, LOCAL_MAX_BODY_BYTES);
    if (text === null) return tooLarge("The request is too large. Review fewer files at a time.");
    let body: Record<string, unknown> | null = null;
    try {
      body = obj(JSON.parse(text));
    } catch {
      // Answered below.
    }
    const baseSha = body?.baseSha;
    const diff = body?.diff;
    if (typeof baseSha !== "string" || !/^[0-9a-f]{40}$/.test(baseSha) || typeof diff !== "string") {
      return localJson({ error: "bad_request", message: "Send { baseSha, diff }: a full commit SHA and a unified diff." }, 400);
    }
    const checked = checkLocalDiff(diff);
    if (!checked.ok) {
      if (checked.code === "too_large") return tooLarge(checked.message);
      return localJson({ error: checked.code, message: checked.message, ...(checked.secrets ? { secrets: checked.secrets } : {}) }, 422);
    }
    const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
    const org = ctx.onShard(access.shard);
    const unavailable = () => localJson({ error: "storage_unavailable", message: "The diff could not be stored. Try again later." }, 503);
    if (!bucket || typeof bucket.put !== "function") return unavailable();
    const created = await org.runMutation(internal.localReviews.create, { caller: access.caller, baseSha, diffHash: await sha256Hex(diff) });
    if (!created.ok) {
      if (created.code === "no_model") return localJson({ error: created.code, message: "No model is set up for this repository." }, 409);
      return localJson({ error: created.code, message: "Too many local reviews. Try again later." }, 429, { "retry-after": String(created.retryAfterSeconds) });
    }
    const { id, expiresAt } = created;
    // Also when this request repeats one that may never have finished storing the diff.
    if (created.receiving) {
      let stored = true;
      try {
        await bucket.put(localDiffKey(orgKeyOfShard(access.shard), id), diff, { httpMetadata: { contentType: "text/x-diff; charset=utf-8" } });
      } catch {
        stored = false;
      }
      const queued = await org.runMutation(internal.localReviews.submit, { id, stored });
      if (!stored) return unavailable();
      // Turned off, or its token revoked, while the diff was on its way.
      if (!queued) return localJson({ error: "canceled", message: "The review was canceled." }, 409);
    }
    return localJson({ id, status: "queued", expiresAt }, 202);
  }),
});

http.route({
  pathPrefix: "/local-reviews/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const access = await localAccess(ctx, request);
    if (access instanceof Response) return access;
    const found = access.id ? await ctx.onShard(access.shard).runQuery(internal.localReviews.status, { caller: access.caller, id: access.id }) : null;
    if (!found) return localJson({ error: "not_found" }, 404);
    const { expired, ...review } = found;
    if (expired) return localJson({ error: "expired", message: "The result was deleted 24 hours after the review was requested." }, 410);
    if (review.status !== "completed") return localJson(review, 200);
    const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
    const object = await bucket?.get(localResultKey(orgKeyOfShard(access.shard), review.id));
    if (!object) return localJson({ error: "storage_unavailable", message: "The result could not be read." }, 503);
    return localJson({ ...review, result: JSON.parse(await object.text()) }, 200);
  }),
});

http.route({
  pathPrefix: "/local-reviews/",
  method: "DELETE",
  handler: httpAction(async (ctx, request) => {
    const access = await localAccess(ctx, request);
    if (access instanceof Response) return access;
    const canceled = access.id ? await ctx.onShard(access.shard).runMutation(internal.localReviews.cancel, { caller: access.caller, id: access.id }) : null;
    return canceled ? localJson(canceled, 200) : localJson({ error: "not_found" }, 404);
  }),
});

http.route({
  path: "/webhooks/github",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const secret = ctx.env.GITHUB_WEBHOOK_SECRET;
    if (!secret) {
      return json({ error: "webhook_secret_not_configured" }, 503);
    }

    const rawBody = await request.text();
    const signature = request.headers.get("x-hub-signature-256");
    const valid = await verifyGitHubSignature(secret, rawBody, signature);
    if (!valid) {
      return json({ error: "invalid_signature" }, 401);
    }

    const event = request.headers.get("x-github-event") ?? "unknown";
    const deliveryId = request.headers.get("x-github-delivery");
    if (!deliveryId) {
      return json({ error: "missing_delivery_id" }, 400);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return json({ error: "invalid_json" }, 400);
    }
    const payload = obj(parsed);
    if (!payload) {
      return json({ error: "invalid_json" }, 400);
    }

    const action = str(payload, "action") ?? undefined;
    const global = ctx.onShard(GLOBAL_SHARD);
    const dedupe = await global.runMutation(internal.installations.recordWebhookDelivery, {
      deliveryId,
      event,
      ...(action !== undefined ? { action } : {}),
    });

    if (dedupe.duplicate) {
      return json({ accepted: true, duplicate: true, event, deliveryId }, 200);
    }

    let result: WebhookDispatch;
    try {
      result = await dispatch(ctx, event, action ?? "", payload);
    } catch (error) {
      // Let GitHub's redelivery run the event again instead of being deduplicated as already handled.
      await global.runMutation(internal.installations.forgetWebhookDelivery, { deliveryId });
      console.error(
        `prunae: webhook ${event}${action ? `.${action}` : ""} (${deliveryId}) dispatch failed: ${
          error instanceof Error ? error.name : "Error"
        }`,
      );
      return json({ error: "dispatch_failed", event, deliveryId }, 500);
    }

    return json({ accepted: true, duplicate: false, event, deliveryId, dispatch: result }, 202);
  }),
});

export default http;
