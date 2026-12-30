/**
 * `@prunae` PR chat, review-thread replies and whole-fix verification (Epic 5, freecorps/prunae#19 + #20).
 *
 * ```text
 * GitHub comment ─► http.ts onComment ─► chat:handleComment (org shard mutation)
 *                     ├── @prunae ignore         → PR ignored (auto-reviews skip it) or, in a finding thread, the
 *                     │                            finding dismissed; a notice is posted (chat:deliver)
 *                     │                            (`ignore` and `resume` need write access)
 *                     ├── "false positive" reply → verification; proven right for someone with write access, the finding is
 *                     │                            dismissed (+ pending learned-rule proposal)
 *                     ├── "fixed" reply          → verification message ┐
 *                     └── anything else          → chat message        ├─► chat:runAgent on llmPool, chat lane
 * dashboard ─────────► chat:sendMessage ────────────────────────────────┘    (priority 10, one slot per answer)
 *
 * chat:runAgent: 👀 → PR head → (chat: Turn 1 + lookups → Turn 2) | (verify: evidence windows → submit_verdict)
 *                → message row → GitHub reply (+ thread resolved when proven fixed) → 🚀
 * ```
 *
 * Threads and messages are plain tables (`chatThreads`, `chatMessages`) so one reactive query serves the dashboard.
 * GitHub is optional everywhere: without App credentials (or an injected runtime adapter) answers are still stored,
 * just not posted.
 */
import { refreshPulse } from "./overview";
import { EmberError, v } from "@freecorps/ember-server";
import { vOnCompleteArgs } from "@freecorps/ember-workpool";
import { estimateTokens } from "@freecorps/prunae-core";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  fromAuth,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
  type ActionCtx,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { applyFindingFeedback, rememberRejection } from "./findings";
import { activeEndpoint, exhaustedUntil } from "../src/llm/failover.ts";
import { enqueueLaneAction, estimateCallCost, governedStream, LLM_PRIORITY, resolveApiKey } from "./llm";
import { writeAccess } from "./githubAccess";
import { ensureInstalledRepository, followRename } from "./repos";
import { SnapshotCache, type SnapshotSource } from "../src/context/snapshotCache.ts";
import { getGitHubAppAuth } from "../src/github/auth.ts";
import { createInstallationClient } from "../src/github/client.ts";
import { guardOutbound } from "../src/github/outbound.ts";
import type { PullRequestFile, ReactionContent, ReactionTarget } from "../src/github/types.ts";
import {
  buildChatPrompt,
  CHAT_SYSTEM_PROMPT,
  CHAT_TOOLS,
  executeChatLookups,
  type ChatCitation,
  type ChatFinding,
  type ChatLookupResult,
} from "../src/chat/tools.ts";
import { recentHistory } from "../src/chat/history.ts";
import { type LlmRequest, type LlmResult } from "../src/llm/client.ts";
import { isLlmError, LlmError } from "../src/llm/errors.ts";
import { runStructured, type AttemptResult } from "../src/llm/structured.ts";
import { hasToolMarkup as hasRawToolMarkup, stripToolMarkup } from "../src/llm/textToolCalls.ts";
import type { LlmMessage } from "../src/llm/types.ts";
import { effectiveOutputCap, endpointModel, openEndedReasoning, type LlmEndpointConfig } from "../src/llm/presets.ts";
import { getReviewRuntime, type ReviewGitHub } from "../src/review/runtime.ts";
import { redactText } from "../src/review/trace.ts";
import {
  buildEvidenceWindows,
  buildVerificationPrompt,
  changedLines,
  claimsFix,
  classifyReplyFeedback,
  guardVerdict,
  hasReadableEvidence,
  parseReferences,
  readVerdictPayloads,
  renderVerdictReply,
  SUBMIT_VERDICT,
  SUBMIT_VERDICT_TOOL,
  VERIFY_SYSTEM_PROMPT,
  type EvidenceRole,
  type EvidenceSource,
  type EvidenceWindow,
  type FixVerdict,
  type ParsedVerdict,
} from "../src/threads/evidence.ts";

const GLOBAL_SHARD = "global:main";
/** The R2 bucket type, named through `SnapshotCache` so codegen does not need the Workers types. */
type Bucket = ConstructorParameters<typeof SnapshotCache>[0]["bucket"];

export const CHAT_MAX_LENGTH = 4_000;
/** Messages of a thread replayed to the model. */
const HISTORY_MESSAGES = 10;
const ANSWER_MAX_CHARS = 12_000;

// ---------------------------------------------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------------------------------------------

const vPrunaeCommand = v.union(
  v.object({ kind: v.literal("review"), rest: v.optional(v.boolean()) }),
  v.object({ kind: v.literal("help") }),
  v.object({ kind: v.literal("resume") }),
  v.object({ kind: v.literal("ignore"), reason: v.string() }),
  v.object({ kind: v.literal("chat"), instruction: v.string() }),
  // `@prunae fix` is routed to `autofix:request` by the webhook; accepted here so a request is never rejected.
  v.object({ kind: v.literal("fix"), mode: v.union(v.literal("suggestion"), v.literal("branch")), instruction: v.string() }),
);

const vCommentSource = v.union(v.literal("issue_comment"), v.literal("pull_request_review_comment"));

/** `ChatCommentRequest` of `ember/http.ts`: the comment that addresses Prunae, already routed to this org shard. */
export const vChatCommentRequest = {
  orgShardKey: v.string(),
  githubInstallationId: v.number(),
  repository: v.object({ githubRepoId: v.number(), fullName: v.string() }),
  prNumber: v.number(),
  prTitle: v.optional(v.string()),
  source: vCommentSource,
  trigger: v.union(v.literal("mention"), v.literal("thread_reply")),
  command: vPrunaeCommand,
  comment: v.object({
    id: v.number(),
    author: v.string(),
    body: v.string(),
    inReplyToId: v.union(v.number(), v.null()),
    path: v.union(v.string(), v.null()),
  }),
  finding: v.union(v.object({ findingId: v.id("findings"), reviewId: v.id("reviews") }), v.null()),
  access: v.optional(v.union(v.literal("granted"), v.literal("denied"), v.literal("unknown"))),
};

const vCitation = v.object({
  id: v.string(),
  tool: v.string(),
  label: v.string(),
  detail: v.optional(v.string()),
  href: v.optional(v.string()),
});

const vVerdict = v.union(v.literal("fixed"), v.literal("still_open"), v.literal("unverifiable"));

export type ChatMode = Doc<"chatMessages">["kind"];

export interface ChatHandleResult {
  status: "queued" | "pr_ignored" | "finding_dismissed" | "permission_denied" | "duplicate" | "repo_disabled";
  threadId?: Id<"chatThreads">;
  messageId?: Id<"chatMessages">;
  mode?: ChatMode;
  /** Set when a thread reply carried feedback on its finding. */
  feedback?: "dismiss";
  /** The `llmPool` lane item running the answer (absent when no endpoint is configured). */
  lane?: "chat";
  priority?: number;
  workId?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// Shared helpers (mutations)
// ---------------------------------------------------------------------------------------------------------------

type ReadCtx = { db: QueryCtx["db"] };

function endpointFor(ctx: ReadCtx, repo: Doc<"repositories">): Doc<"llmEndpoints"> | null {
  const linked = repo.endpointId !== undefined ? ctx.db.get(repo.endpointId) : null;
  if (linked && linked.enabled) return linked;
  return ctx.db.query("llmEndpoints").collect().find((e) => e.enabled) ?? null;
}

function chatEndpoint(ctx: ReadCtx & { now: number }, repo: Doc<"repositories">) {
  const role = ctx.db.query("orgSettings").first()?.modelRoles.find(r => r.role === "chat") ?? null;
  const assigned = role?.endpointId ? ctx.db.get(role.endpointId) : null;
  const chatRole = role && (!role.endpointId || assigned?.enabled) ? role : null;
  const start = assigned?.enabled ? assigned : endpointFor(ctx, repo);
  const endpoint = start?.fallbackEndpointId ? activeEndpoint(start, ctx.db.query("llmEndpoints").collect(), ctx.now) : start;
  return { endpoint, chatRole };
}

function latestReview(ctx: ReadCtx, repoId: Id<"repositories">, prNumber: number): Doc<"reviews"> | null {
  return (
    ctx.db
      .query("reviews")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repoId).eq("prNumber", prNumber))
      .collect()
      .sort((a, b) => b.startedAt - a.startedAt)[0] ?? null
  );
}

function threadMessages(ctx: ReadCtx, threadId: Id<"chatThreads">): Doc<"chatMessages">[] {
  return ctx.db
    .query("chatMessages")
    .withIndex("by_thread", (q) => q.eq("threadId", threadId))
    .collect()
    .sort((a, b) => a.createdAt - b.createdAt || (a._id < b._id ? -1 : 1));
}

/** Starts the answer: one chat-lane item on `llmPool` when an endpoint exists, else a plain scheduled run. */
function startRun(
  ctx: MutationCtx,
  repo: Doc<"repositories">,
  messageId: Id<"chatMessages">,
  stage: "chat" | "thread_reply",
): Pick<ChatHandleResult, "lane" | "priority" | "workId"> {
  const { endpoint } = chatEndpoint(ctx, repo);
  if (!endpoint) {
    // No endpoint: the run reports the setup problem on the message (and on GitHub) without any LLM call.
    ctx.scheduler.runAfter(0, internal.chat.runAgent, { messageId, stage });
    return {};
  }
  const scheduled = enqueueLaneAction(ctx, {
    endpointId: endpoint._id,
    stage,
    lane: "chat",
    fn: internal.chat.runAgent,
    args: { messageId, stage },
    onComplete: internal.chat.runSettled,
    context: { messageId },
  });
  ctx.db.patch(messageId, { workId: scheduled.workId });
  return { lane: "chat", priority: scheduled.priority, workId: scheduled.workId };
}

function insertAssistant(
  ctx: MutationCtx,
  threadId: Id<"chatThreads">,
  kind: ChatMode,
  fields: { triggerMessageId: Id<"chatMessages">; text?: string; status?: Doc<"chatMessages">["status"]; triggerCommentId?: number },
): Id<"chatMessages"> {
  const id = ctx.db.insert("chatMessages", {
    threadId,
    role: "assistant",
    kind,
    triggerMessageId: fields.triggerMessageId,
    text: fields.text ?? "",
    status: fields.status ?? "streaming",
    ...(fields.triggerCommentId !== undefined ? { triggerCommentId: fields.triggerCommentId } : {}),
    createdAt: ctx.now,
    ...(fields.status === "done" ? { completedAt: ctx.now } : {}),
  });
  ctx.db.patch(threadId, { updatedAt: ctx.now });
  return id;
}

// ---------------------------------------------------------------------------------------------------------------
// GitHub entry point
// ---------------------------------------------------------------------------------------------------------------

/**
 * A comment addressed to Prunae (`@prunae …` or a reply in a Prunae finding thread), on `org:<key>`. Idempotent per
 * GitHub comment id.
 */
export const handleComment = internalMutation({
  args: vChatCommentRequest,
  handler: (ctx, req): ChatHandleResult => {
    const existing = ctx.db
      .query("repositories")
      .withIndex("by_github_repo_id", (q) => q.eq("githubRepoId", req.repository.githubRepoId))
      .first();
    if (existing && !existing.enabled) return { status: "repo_disabled" };
    if (existing) followRename(ctx, existing, req.repository.fullName);
    const repoId = existing?._id ?? ensureInstalledRepository(ctx, req.repository).repoId;
    const repo = ctx.db.get(repoId);
    if (!repo) return { status: "repo_disabled" };

    const duplicate = ctx.db
      .query("chatMessages")
      .withIndex("by_github_comment", (q) => q.eq("githubCommentId", req.comment.id))
      .first();
    if (duplicate) return { status: "duplicate", threadId: duplicate.threadId, messageId: duplicate._id };

    const finding = req.finding ? ctx.db.get(req.finding.findingId) : null;
    const rootCommentId = req.source === "pull_request_review_comment" ? (req.comment.inReplyToId ?? req.comment.id) : undefined;
    const threads = ctx.db
      .query("chatThreads")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", req.prNumber))
      .collect();
    const review = latestReview(ctx, repo._id, req.prNumber);
    let thread = threads.find(
      (t) => t.origin === "github" && t.githubSource === req.source && t.githubRootCommentId === rootCommentId,
    );
    if (!thread) {
      const threadId = ctx.db.insert("chatThreads", {
        repoId: repo._id,
        repoFullName: repo.fullName,
        prNumber: req.prNumber,
        prTitle: req.prTitle?.trim() || review?.prTitle || `#${req.prNumber}`,
        ...(finding ? { reviewId: finding.reviewId, findingId: finding._id } : review ? { reviewId: review._id } : {}),
        origin: "github",
        githubSource: req.source,
        ...(rootCommentId !== undefined ? { githubRootCommentId: rootCommentId } : {}),
        createdAt: ctx.now,
        updatedAt: ctx.now,
      });
      const created = ctx.db.get(threadId);
      if (!created) return { status: "repo_disabled" };
      thread = created;
    }

    const triggerMessageId = ctx.db.insert("chatMessages", {
      threadId: thread._id,
      role: "user",
      kind: "chat",
      text: req.comment.body.slice(0, 20_000),
      status: "done",
      author: req.comment.author,
      githubCommentId: req.comment.id,
      createdAt: ctx.now,
      completedAt: ctx.now,
    });

    if ((req.command.kind === "ignore" || req.command.kind === "resume") && req.access !== "granted") {
      const text = req.access === "denied"
        ? `Only people with write access to this repository can use \`@prunae ${req.command.kind}\`. Nothing changed.`
        : `I couldn't check your write access to this repository, so \`@prunae ${req.command.kind}\` changed nothing. Please try again.`;
      const messageId = insertAssistant(ctx, thread._id, "notice", { text, status: "done", triggerMessageId, triggerCommentId: req.comment.id });
      ctx.scheduler.runAfter(0, internal.chat.deliver, { messageId });
      return { status: "permission_denied", threadId: thread._id, messageId, mode: "notice" };
    }

    if (req.command.kind === "help" || req.command.kind === "resume") {
      if (req.command.kind === "resume") {
        const settings = ctx.db.query("pullRequestSettings")
          .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", req.prNumber)).first();
        if (settings?.ignored) ctx.db.patch(settings._id, { ignored: false, updatedAt: ctx.now });
      }
      const text = req.command.kind === "resume" ? "PR unmuted. Future pushes follow repository settings."
        : "`@prunae review` reviews the full PR. `review-rest` retries missed files. `ignore` mutes automatic reviews or dismisses a finding in its thread. `resume` unmutes the PR. `fix` suggests a patch. `ignore`, `resume` and `fix branch` require write access.";
      const messageId = insertAssistant(ctx, thread._id, "notice", { text, status: "done", triggerMessageId, triggerCommentId: req.comment.id });
      ctx.scheduler.runAfter(0, internal.chat.deliver, { messageId });
      return { status: "queued", threadId: thread._id, messageId, mode: "notice" };
    }

    // `@prunae ignore`: inside a finding thread it dismisses that finding; anywhere else it mutes auto-reviews.
    if (req.command.kind === "ignore") {
      const reason = req.command.reason.trim();
      let text: string;
      let status: ChatHandleResult["status"];
      if (finding) {
        applyFindingFeedback(ctx, finding, "dismiss", {
          reason: reason || `dismissed with @prunae ignore by ${req.comment.author}`,
          source: "github",
          actor: req.comment.author,
        });
        text = `👍 Dismissed this finding${reason ? ` (${reason})` : ""}. I'll use it to propose a learned rule for future reviews.`;
        status = "finding_dismissed";
      } else {
        const settings = ctx.db
          .query("pullRequestSettings")
          .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", req.prNumber))
          .first();
        const patch = {
          ignored: true,
          ignoredBy: req.comment.author,
          ...(reason ? { ignoredReason: reason } : {}),
          updatedAt: ctx.now,
        };
        if (settings) ctx.db.patch(settings._id, patch);
        else ctx.db.insert("pullRequestSettings", { repoId: repo._id, prNumber: req.prNumber, ...patch });
        text = `👍 Prunae will skip automatic reviews on this pull request${reason ? ` (${reason})` : ""}. Mention \`@prunae review\` to run one anyway.`;
        status = "pr_ignored";
      }
      const messageId = insertAssistant(ctx, thread._id, "notice", { text, status: "done", triggerMessageId, triggerCommentId: req.comment.id });
      ctx.scheduler.runAfter(0, internal.chat.deliver, { messageId });
      return { status, threadId: thread._id, messageId, mode: "notice" };
    }

    const mode: ChatMode = finding && (classifyReplyFeedback(req.comment.body) || claimsFix(req.comment.body)) ? "verification" : "chat";
    const stage = finding || req.trigger === "thread_reply" ? "thread_reply" : "chat";
    const messageId = insertAssistant(ctx, thread._id, mode, { triggerMessageId, triggerCommentId: req.comment.id });
    const run = startRun(ctx, repo, messageId, stage);
    return { status: "queued", threadId: thread._id, messageId, mode, ...run };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Dashboard API
// ---------------------------------------------------------------------------------------------------------------

function withMessages(ctx: ReadCtx, thread: Doc<"chatThreads">) {
  return { ...thread, messages: threadMessages(ctx, thread._id) };
}

/** `@prunae` threads of the org, most recently active first, each with its messages. */
export const listThreads = query({
  shard: { org: fromAuth("org") },
  args: { repoFullName: v.optional(v.string()), prNumber: v.optional(v.number()), limit: v.optional(v.number()) },
  handler: (ctx, { repoFullName, prNumber, limit }) => {
    const wanted = repoFullName?.toLowerCase();
    return ctx.db
      .query("chatThreads")
      .withIndex("by_updated")
      .order("desc")
      .filter((q) =>
        q.and(
          ...(wanted !== undefined ? [q.eq(q.field("repoFullName"), wanted)] : []),
          ...(prNumber !== undefined ? [q.eq(q.field("prNumber"), prNumber)] : []),
        ),
      )
      .take(Math.max(1, Math.min(200, Math.floor(limit ?? 50))))
      .map((t) => withMessages(ctx, t));
  },
});

export const getThread = query({
  shard: { org: fromAuth("org") },
  args: { threadId: v.id("chatThreads") },
  handler: (ctx, { threadId }) => {
    const thread = ctx.db.get(threadId);
    return thread ? withMessages(ctx, thread) : null;
  },
});

/** Asks Prunae from the dashboard: continues `threadId`, or starts a thread about `repoFullName#prNumber`. */
export const sendMessage = mutation({
  shard: { org: fromAuth("org") },
  args: {
    threadId: v.optional(v.id("chatThreads")),
    repoFullName: v.string(),
    prNumber: v.number(),
    reviewId: v.optional(v.id("reviews")),
    text: v.string(),
  },
  handler: (ctx, args) => {
    const text = args.text.trim();
    if (text === "") throw new EmberError("ValidationError", "The message is empty.");
    if (text.length > CHAT_MAX_LENGTH) throw new EmberError("ValidationError", `Keep messages under ${CHAT_MAX_LENGTH} characters.`);
    const identity = ctx.auth.getUserIdentity();
    const author = identity?.subject ?? "dashboard";

    let thread: Doc<"chatThreads"> | null = null;
    if (args.threadId !== undefined) {
      thread = ctx.db.get(args.threadId);
      if (!thread) throw new EmberError("NotFound", "Chat thread not found.");
    }
    const fullName = (thread?.repoFullName ?? args.repoFullName).toLowerCase();
    const repo = ctx.db
      .query("repositories")
      .withIndex("by_full_name", (q) => q.eq("fullName", fullName))
      .first();
    if (!repo) throw new EmberError("NotFound", `Repository ${args.repoFullName} is not connected.`);
    if (!thread) {
      const review =
        args.reviewId !== undefined ? ctx.db.get(args.reviewId) : latestReview(ctx, repo._id, args.prNumber);
      const threadId = ctx.db.insert("chatThreads", {
        repoId: repo._id,
        repoFullName: repo.fullName,
        prNumber: args.prNumber,
        prTitle: review?.prTitle ?? `#${args.prNumber}`,
        ...(review && review.repoId === repo._id ? { reviewId: review._id } : {}),
        origin: "dashboard",
        createdAt: ctx.now,
        updatedAt: ctx.now,
      });
      thread = ctx.db.get(threadId);
      if (!thread) throw new EmberError("NotFound", "Chat thread not found.");
    }
    const triggerMessageId = ctx.db.insert("chatMessages", {
      threadId: thread._id,
      role: "user",
      kind: "chat",
      text,
      status: "done",
      author,
      createdAt: ctx.now,
      completedAt: ctx.now,
    });
    const messageId = insertAssistant(ctx, thread._id, "chat", { triggerMessageId });
    startRun(ctx, repo, messageId, "chat");
    return { threadId: thread._id, messageId };
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Run bookkeeping
// ---------------------------------------------------------------------------------------------------------------

/** Everything one answer needs, read in one snapshot. */
export const runContext = internalQuery({
  args: { messageId: v.id("chatMessages") },
  handler: (ctx, { messageId }) => {
    const message = ctx.db.get(messageId);
    if (!message) return null;
    const thread = ctx.db.get(message.threadId);
    if (!thread) return null;
    const repo = ctx.db.get(thread.repoId);
    if (!repo) return null;
    const linked = message.triggerMessageId ? ctx.db.get(message.triggerMessageId) :
      message.triggerCommentId !== undefined ? ctx.db.query("chatMessages")
        .withIndex("by_github_comment", q => q.eq("githubCommentId", message.triggerCommentId!)).first() : null;
    const question = linked?.threadId === thread._id && linked.role === "user" ? linked : null;
    // A deleted or invalid explicit link must never redirect the answer to a different author.
    if (message.triggerMessageId && !question) return null;
    const { trigger, history } = recentHistory(message, HISTORY_MESSAGES, (before, size) =>
      ctx.db
        .query("chatMessages")
        .withIndex("by_thread", (q) => {
          const range = q.eq("threadId", thread._id);
          return before === null ? range.lte("createdAt", message.createdAt) : range.lt("createdAt", before);
        })
        .order("desc")
        .take(size),
      question,
    );
    const finding = thread.findingId !== undefined ? ctx.db.get(thread.findingId) : null;
    const findingReview = finding ? ctx.db.get(finding.reviewId) : null;
    const review = latestReview(ctx, repo._id, thread.prNumber) ??
      (thread.reviewId !== undefined ? ctx.db.get(thread.reviewId) : null);
    const findings = ctx.db
      .query("findings")
      .withIndex("by_repo_pr", (q) => q.eq("repoId", repo._id).eq("prNumber", thread.prNumber))
      .collect()
      .filter((f) => f.status !== "draft")
      .sort((a, b) => a.createdAt - b.createdAt);
    // The chat role names a model for its own endpoint. When that endpoint is gone or disabled the whole role is
    // ignored, so its model id is never sent to the repository's fallback endpoint.
    const { endpoint, chatRole } = chatEndpoint(ctx, repo);
    return {
      message,
      thread,
      repo,
      chatRole,
      endpoint,
      trigger,
      history,
      finding,
      findingReview,
      review,
      findings,
    };
  },
});

type RunContext = NonNullable<Awaited<ReturnType<typeof loadRunContext>>>;

function loadRunContext(ctx: ActionCtx, messageId: Id<"chatMessages">) {
  return ctx.runQuery(internal.chat.runContext, { messageId });
}

export const completeMessage = internalMutation({
  args: {
    messageId: v.id("chatMessages"),
    text: v.string(),
    status: v.union(v.literal("done"), v.literal("error")),
    citations: v.optional(v.array(vCitation)),
    reasoning: v.optional(v.string()),
    reasoningMs: v.optional(v.number()),
    verdict: v.optional(vVerdict),
    error: v.optional(v.string()),
  },
  handler: (ctx, { messageId, ...fields }) => {
    const message = ctx.db.get(messageId);
    if (!message) return null;
    ctx.db.patch(messageId, {
      text: fields.text,
      status: fields.status,
      completedAt: ctx.now,
      ...(fields.citations !== undefined && fields.citations.length > 0 ? { citations: fields.citations } : {}),
      ...(fields.reasoning !== undefined && fields.reasoning !== "" ? { reasoning: fields.reasoning } : {}),
      ...(fields.reasoningMs !== undefined ? { reasoningMs: fields.reasoningMs } : {}),
      ...(fields.verdict !== undefined ? { verdict: fields.verdict } : {}),
      ...(fields.error !== undefined ? { error: fields.error } : {}),
    });
    ctx.db.patch(message.threadId, { updatedAt: ctx.now });
    return null;
  },
});

export const recordPosted = internalMutation({
  args: { messageId: v.id("chatMessages"), githubCommentId: v.number() },
  handler: (ctx, { messageId, githubCommentId }) => {
    if (ctx.db.get(messageId)) ctx.db.patch(messageId, { githubCommentId });
    return null;
  },
});

/** A whole-fix verdict on the finding: `fixed` resolves it; the others keep it open. */
export const recordVerification = internalMutation({
  args: { findingId: v.id("findings"), verdict: vVerdict, dispute: v.optional(v.object({ actor: v.string(), reason: v.string() })) },
  handler: (ctx, { findingId, verdict, dispute }) => {
    const finding = ctx.db.get(findingId);
    if (!finding) return { resolved: false };
    const resolve = verdict === "fixed" && (finding.status === "posted" || finding.status === "draft");
    // A maintainer disputing the finding is a rejection even when the code cannot prove them right: later rounds
    // must not raise it again (the evidence gates' rejected-finding memory).
    if (dispute) rememberRejection(ctx, finding, "dispute");
    if (dispute && resolve) {
      applyFindingFeedback(ctx, finding, "dismiss", { ...dispute, source: "github" });
      ctx.db.patch(findingId, { verification: verdict, retracted: true });
      refreshPulse(ctx, finding.reviewId);
      return { resolved: true };
    }
    ctx.db.patch(findingId, {
      verification: verdict,
      ...(resolve ? { status: "resolved" as const, resolvedAt: ctx.now, retracted: false } : {}),
    });
    refreshPulse(ctx, finding.reviewId);
    return { resolved: resolve };
  },
});

/** `onComplete` of a run's lane item: a crashed run leaves an error on its message instead of a spinner. */
export const runSettled = internalMutation({
  args: vOnCompleteArgs,
  handler: (ctx, { context, result }) => {
    const messageId = (context as { messageId?: Id<"chatMessages"> } | null)?.messageId;
    if (messageId === undefined || result.kind === "success") return null;
    const message = ctx.db.get(messageId);
    if (!message || message.status !== "streaming") return null;
    const error = result.kind === "failed" ? redactText(result.error).slice(0, 500) : "canceled";
    ctx.db.patch(messageId, { status: "error", error, text: message.text || "The answer failed before it finished.", completedAt: ctx.now });
    return null;
  },
});

// ---------------------------------------------------------------------------------------------------------------
// Runtime adapters (actions)
// ---------------------------------------------------------------------------------------------------------------

function describe(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error)).slice(0, 500);
}

async function installationIdOf(ctx: ActionCtx, fullName: string): Promise<number | null> {
  try {
    const route = await ctx.onShard(GLOBAL_SHARD).runQuery(internal.installations.resolveRepoRoute, { fullName });
    return route?.githubInstallationId ?? null;
  } catch {
    return null;
  }
}

/** The repository's GitHub adapter, or `null` when none is configured (answers are then stored, not posted). */
async function githubFor(ctx: ActionCtx, repo: Doc<"repositories">): Promise<ReviewGitHub | null> {
  const runtime = getReviewRuntime();
  const installationId = await installationIdOf(ctx, repo.fullName);
  try {
    if (runtime.github) return guardOutbound(await runtime.github({ owner: repo.owner, repo: repo.name, installationId, env: ctx.env }));
    const appId = typeof ctx.env.GITHUB_APP_ID === "string" ? ctx.env.GITHUB_APP_ID : undefined;
    const privateKey = typeof ctx.env.GITHUB_APP_PRIVATE_KEY === "string" ? ctx.env.GITHUB_APP_PRIVATE_KEY : undefined;
    if (!appId || !privateKey || installationId === null) return null;
    return guardOutbound(createInstallationClient(getGitHubAppAuth({ GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey }), installationId));
  } catch (error) {
    console.warn(`prunae: GitHub unavailable for ${repo.fullName}: ${describe(error)}`);
    return null;
  }
}

function bucketOf(ctx: ActionCtx): Bucket | null {
  const bucket = ctx.env.EMBER_FILES as Bucket | undefined;
  return bucket && typeof bucket.get === "function" ? bucket : null;
}

function snapshotSource(github: ReviewGitHub | null): SnapshotSource {
  if (github) {
    return {
      getFileContent: (owner, repo, path, ref) => github.getFileContent(owner, repo, path, ref),
      getRepoTree: (owner, repo, sha, recursive) => github.getRepoTree(owner, repo, sha, recursive),
    };
  }
  const fail = () => Promise.reject(new Error("GitHub is not configured for this repository"));
  return { getFileContent: fail, getRepoTree: fail };
}

function endpointConfig(endpoint: Doc<"llmEndpoints">, apiKey: string | undefined): LlmEndpointConfig {
  return {
    provider: endpoint.provider,
    baseUrl: endpoint.baseUrl,
    concurrency: endpoint.maxConcurrency,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(endpoint.planId !== undefined ? { plan: endpoint.planId } : {}),
  };
}

type Complete = (request: LlmRequest) => Promise<LlmResult>;

/** One LLM call plus its usage-ledger row (`stage` = `chat` / `thread_reply`); a ledger failure never fails the call. */
function completer(ctx: ActionCtx, configured: Doc<"llmEndpoints">, stage: string, reviewId: Id<"reviews"> | undefined): Complete {
  const runtime = getReviewRuntime();
  const clock = runtime.now ?? Date.now;
  let preferred = configured;
  return async (request) => {
    let endpoint = preferred;
    const deadline = Date.now() + (request.deadlineMs ?? 600_000);
    const tried: Id<"llmEndpoints">[] = [];
    let result: LlmResult;
    for (;;) {
      tried.push(endpoint._id);
      const options = {
        endpoint: endpointConfig(endpoint, resolveApiKey(ctx.env, endpoint.secretRef)),
        ...(runtime.llmFetch ? { fetch: runtime.llmFetch } : {}),
        ...(runtime.now ? { now: runtime.now } : {}),
      };
      try {
        result = await governedStream(ctx, endpoint._id, options, { ...request, deadlineMs: deadline - Date.now() }, true);
        break;
      } catch (error) {
        if (!isLlmError(error) || error.category !== "quota_exhausted") throw error;
        await ctx.runMutation(internal.endpoints.markExhausted, { endpointId: endpoint._id, until: exhaustedUntil(clock(), error.retryAfterMs) });
        const next = await ctx.runQuery(internal.endpoints.activeFor, { endpointId: configured._id, now: clock(), tried });
        if (!next || Date.now() >= deadline) throw error;
        endpoint = next;
        preferred = next;
      }
    }
    const model = result.model ?? request.model;
    const cost = estimateCallCost(endpoint, model, result.usage);
    try {
      await ctx.runMutation(internal.usage.record, {
        endpointId: endpoint._id,
        ...(reviewId !== undefined ? { reviewId, rollupReview: false } : {}),
        stage,
        model,
        inputTokens: result.usage.inputTokens,
        cachedInputTokens: result.usage.cachedInputTokens,
        outputTokens: result.usage.outputTokens,
        reasoningTokens: result.usage.reasoningTokens,
        estimatedUsd: cost.estimatedUsd,
        estimatedPlanCredits: cost.estimatedPlanCredits,
        durationMs: result.latencyMs,
      });
    } catch (error) {
      console.error(`prunae: chat usage record failed: ${describe(error)}`);
    }
    return result;
  };
}

class ChatSetupError extends Error {
  override name = "ChatSetupError";
}

interface PrHead {
  headSha: string | null;
  baseSha: string | null;
  title: string;
}

async function pullRequestHead(github: ReviewGitHub | null, context: RunContext): Promise<PrHead> {
  const fallback: PrHead = {
    headSha: context.review?.headSha ?? null,
    baseSha: context.review?.baseSha ?? null,
    title: context.thread.prTitle,
  };
  if (!github) return fallback;
  try {
    const pr = await github.getPullRequest(context.repo.owner, context.repo.name, context.thread.prNumber);
    return { headSha: pr.head.sha, baseSha: pr.base.sha, title: pr.title || fallback.title };
  } catch (error) {
    console.warn(`prunae: PR head unavailable for ${context.repo.fullName}#${context.thread.prNumber}: ${describe(error)}`);
    return fallback;
  }
}

function toChatFinding(f: Doc<"findings">): ChatFinding {
  return {
    id: f._id,
    path: f.path,
    line: f.line,
    ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
    severity: f.severity,
    category: f.category,
    title: f.title,
    body: f.body,
    status: f.status,
    ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
  };
}

function bounded(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text;
  let out = "";
  for (const line of text.split("\n")) {
    if (estimateTokens(`${out}${line}\n`) > maxTokens) return `${out}… [truncated]\n`;
    out += `${line}\n`;
  }
  return out;
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;

// ---------------------------------------------------------------------------------------------------------------
// Chat answer
// ---------------------------------------------------------------------------------------------------------------

interface AgentOutcome {
  text: string;
  status: "done" | "error";
  citations: ChatCitation[];
  reasoning?: string;
  reasoningMs?: number;
  error?: string;
  verdict?: FixVerdict;
  /** Resolve the finding's GitHub thread once the reply is posted. */
  resolveThread?: boolean;
  /** Keep the reply off GitHub (an empty answer is worse than none); the dashboard still shows the failure. */
  silent?: boolean;
  lookups?: number;
}

const PROVIDER_DEFAULT_CHAT_MODEL: Readonly<Record<string, string>> = {
  opendesign: "deepseek-v4.1-flash-eco",
  openai: "gpt-5.2",
  anthropic: "claude-sonnet-5-5",
  "cloudflare-gateway": "openai/gpt-5.2",
  "workers-ai": "@cf/openai/gpt-oss-120b",
};

function requireModel(context: RunContext): { endpoint: Doc<"llmEndpoints">; model: string } {
  if (!context.endpoint) throw new ChatSetupError("no LLM endpoint is configured for this repository");
  // The org's chat role wins; then the repository's review model; then the provider default.
  const model = endpointModel(context.endpoint.provider, context.chatRole?.model.trim() || context.repo.reviewModel?.trim() || PROVIDER_DEFAULT_CHAT_MODEL[context.endpoint.provider] || "");
  if (!model) throw new ChatSetupError("the repository has no review model configured");
  return { endpoint: context.endpoint, model };
}

async function runChat(ctx: ActionCtx, context: RunContext, github: ReviewGitHub | null, head: PrHead, stage: string): Promise<AgentOutcome> {
  const { endpoint, model } = requireModel(context);
  const complete = completer(ctx, endpoint, stage, context.thread.reviewId);
  const findings = context.findings.map(toChatFinding);
  const threadFinding = context.finding ? toChatFinding(context.finding) : undefined;
  const question = context.trigger?.text ?? "";
  const prompt = buildChatPrompt({
    repoFullName: context.repo.fullName,
    prNumber: context.thread.prNumber,
    prTitle: head.title,
    headSha: head.headSha,
    author: context.trigger?.author ?? "developer",
    question,
    ...(threadFinding ? { finding: threadFinding } : {}),
    findings: findings.filter((f) => f.status === "posted"),
  });
  const messages: LlmMessage[] = [
    { role: "system", content: CHAT_SYSTEM_PROMPT },
    ...context.history.map((m): LlmMessage => (m.role === "user" ? { role: "user", content: m.text } : { role: "assistant", content: m.text })),
    { role: "user", content: prompt },
  ];

  const bucket = bucketOf(ctx);
  const canLookUp = bucket !== null && head.headSha !== null && SHA_RE.test(head.headSha);
  // A chat answer is open-ended: models whose thinking never converges there (DeepSeek) answer without thinking, and a
  // thinking answer gets the model's reasoning reserve on top of its cap, so thinking cannot eat the whole reply.
  const config = endpointConfig(endpoint, undefined);
  const chatReasoning = context.chatRole?.reasoning;
  const reasoningEffort = openEndedReasoning(config, model, chatReasoning === undefined || chatReasoning === "auto" ? "low" : chatReasoning);
  const thinking = reasoningEffort !== "none";
  const base: Omit<LlmRequest, "messages"> = {
    model,
    reasoningMode: thinking ? "thinking" : "none",
    ...(thinking && reasoningEffort !== undefined ? { reasoningEffort } : {}),
    maxOutputTokens: effectiveOutputCap(config, model, getReviewRuntime().maxOutputTokens ?? 2_000, thinking),
    deadlineMs: 120_000,
  };
  const started = Date.now();
  const turn1 = await complete({ ...base, messages, ...(canLookUp ? { tools: CHAT_TOOLS, toolChoice: "auto" as const } : {}) });
  let answer = stripToolMarkup(turn1.text);
  let reasoning = turn1.reasoning;
  let markupSeen = hasRawToolMarkup(turn1.text);
  let results: ChatLookupResult[] = [];
  if (canLookUp && bucket && head.headSha && turn1.toolCalls.length > 0) {
    const headSha = head.headSha;
    const cache = new SnapshotCache({ bucket, github: snapshotSource(github), owner: context.repo.owner, repo: context.repo.name });
    let diff: Promise<string> | null = null;
    const loadDiff = () => {
      diff ??= (async () => {
        const review = context.review;
        if (bucket && review?.r2DiffKey && review.headSha === headSha && review.diffMode !== "incremental") {
          const object = await bucket.get(review.r2DiffKey);
          if (object) return object.text();
        }
        if (!github) throw new Error("the pull request diff is not available (GitHub is not configured)");
        return github.getPullRequestDiff(context.repo.owner, context.repo.name, context.thread.prNumber);
      })();
      return diff;
    };
    results = await executeChatLookups(turn1.toolCalls, {
      lookup: {
        source: cache,
        headSha,
        ...(head.baseSha && SHA_RE.test(head.baseSha) ? { baseSha: head.baseSha } : {}),
        ...(context.finding ? { priorityPaths: [context.finding.path] } : {}),
      },
      loadDiff,
      findings,
      ...(threadFinding ? { threadFindingId: threadFinding.id } : {}),
      repoUrl: `https://github.com/${context.repo.owner}/${context.repo.name}`,
    });
    const turn2 = await complete({
      ...base,
      messages: [
        ...messages,
        {
          role: "assistant",
          content: turn1.text,
          toolCalls: turn1.toolCalls,
          ...(turn1.reasoning ? { reasoning: turn1.reasoning } : {}),
          ...(turn1.reasoningSignature ? { reasoningSignature: turn1.reasoningSignature } : {}),
        },
        ...results.map((r): LlmMessage => ({ role: "tool", toolCallId: r.toolCallId, content: r.content, ...(r.isError ? { isError: true } : {}) })),
      ],
      tools: CHAT_TOOLS,
      toolChoice: "none",
    });
    markupSeen ||= hasRawToolMarkup(turn2.text) || turn2.toolCalls.length > 0;
    const second = stripToolMarkup(turn2.text);
    answer = second.trim() !== "" ? second : answer;
    reasoning = [turn1.reasoning, turn2.reasoning].filter((r) => r.trim() !== "").join("\n\n");
  }
  // No prose yet (the model asked for more lookups, wrote only tool markup, or spent its output cap thinking): one
  // direct answer without tools or thinking, from what was gathered.
  if (answer.trim() === "") {
    const gathered = results.filter((r) => !r.isError).map((r) => r.content.trimEnd()).join("\n\n");
    const direct = () => complete({
      ...base,
      reasoningMode: "none",
      messages: [
        ...messages,
        {
          role: "user",
          content: `${gathered.trim() !== "" ? `Repository lookups already made:\n\n${bounded(gathered, 6_000)}\n\n` : ""}Answer the question now in plain prose. No tool calls are available.`,
        },
      ],
    });
    // One retry after a short pause: a refused or dropped call (e.g. a saturated plan) should not cost the answer.
    const final = await direct().catch(async (error: unknown) => {
      console.error(`prunae: chat direct answer failed, retrying: ${describe(error)}`);
      await (getReviewRuntime().sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(3_000);
      return direct().catch((retryError: unknown) => {
        console.error(`prunae: chat direct answer failed again: ${describe(retryError)}`);
        return null;
      });
    });
    if (final) {
      markupSeen ||= hasRawToolMarkup(final.text);
      answer = stripToolMarkup(final.text);
    }
  }
  if (answer.trim() === "") {
    // Nothing usable. A reply to the bot's own finding thread stays off GitHub (an empty apology helps nobody; the
    // dashboard keeps the failure). A direct question still gets a short note so the asker knows to retry.
    const why = markupSeen ? "the model answered only with tool markup" : "the model returned no answer";
    return {
      text: markupSeen
        ? "I couldn't read the response to the repository lookup. Please retry with a file path and line number."
        : "I couldn't produce an answer this time. Please retry, ideally naming a file and line.",
      status: "error",
      error: why,
      ...(stage === "thread_reply" ? { silent: true } : {}),
      citations: results.flatMap((r) => (r.citation ? [r.citation] : [])),
      reasoningMs: Date.now() - started,
      lookups: results.length,
    };
  }
  const text = redactText(answer.trim()).slice(0, ANSWER_MAX_CHARS);
  return {
    text,
    status: "done",
    citations: results.flatMap((r) => (r.citation ? [r.citation] : [])),
    ...(reasoning.trim() ? { reasoning: redactText(reasoning.trim()).slice(0, 8_000) } : {}),
    reasoningMs: Date.now() - started,
    lookups: results.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Whole-fix verification
// ---------------------------------------------------------------------------------------------------------------

const UNREADABLE_VERDICT: ParsedVerdict = { verdict: "unverifiable", explanation: "The verification answer could not be read." };

async function attemptOf(work: Promise<LlmResult>): Promise<AttemptResult> {
  try {
    return { ok: true, result: await work };
  } catch (error) {
    return { ok: false, category: error instanceof LlmError ? error.category : "transient", error: describe(error) };
  }
}

/**
 * The verdict of one verification call, read from a tool call, recovered markup or JSON in the text. An answer that
 * is there but unreadable gets one non-thinking repair call; an answer cut off by the output cap is asked again once
 * without thinking. Anything else is `unverifiable` (the thread stays open). A failed primary call throws.
 */
async function readVerdictAnswer(complete: Complete, request: LlmRequest, onReasoning: (text: string) => void): Promise<ParsedVerdict> {
  const spec = { tool: SUBMIT_VERDICT_TOOL, key: "verdict", parse: readVerdictPayloads };
  const outcome = await runStructured<ParsedVerdict>({
    ...spec,
    primary: async () => {
      const result = await complete(request);
      onReasoning(result.reasoning);
      return { ok: true, result };
    },
    repair: (messages, tool) =>
      attemptOf(complete({ model: request.model, messages, reasoningMode: "none", tools: [tool], toolChoice: { name: tool.name }, maxOutputTokens: 2_000, deadlineMs: 60_000 })),
  });
  if (outcome.ok) return outcome.value;
  if (outcome.code !== "length") return UNREADABLE_VERDICT;
  const retry = await runStructured<ParsedVerdict>({
    ...spec,
    primary: () => attemptOf(complete({ ...request, reasoningMode: "none", maxOutputTokens: Math.max(4_000, (request.maxOutputTokens ?? 0) * 2), deadlineMs: 60_000 })),
  });
  return retry.ok ? retry.value : UNREADABLE_VERDICT;
}

const MAX_FIX_DIFF_TOKENS = 3_000;
const MAX_EVIDENCE_TOKENS = 6_000;

function addSource(map: Map<string, { anchors: number[]; roles: EvidenceRole[] }>, path: string, role: EvidenceRole, anchors: readonly number[]) {
  const entry = map.get(path) ?? { anchors: [], roles: [] };
  if (!entry.roles.includes(role)) entry.roles.push(role);
  entry.anchors.push(...anchors);
  map.set(path, entry);
}

function rangeAnchors(line: number | undefined, endLine: number | undefined): number[] {
  if (line === undefined) return [];
  const end = Math.min(endLine ?? line, line + 80);
  const out: number[] = [];
  for (let n = line; n <= end; n += 1) out.push(n);
  return out;
}

async function runVerification(ctx: ActionCtx, context: RunContext, github: ReviewGitHub | null, head: PrHead): Promise<AgentOutcome> {
  const finding = context.finding;
  if (!finding) return runChat(ctx, context, github, head, "thread_reply");
  const reply = context.trigger?.text ?? "";
  const originalSha = context.findingReview?.headSha ?? head.headSha ?? "";
  const dispute = classifyReplyFeedback(reply) === "dismiss";
  const headSha = dispute ? originalSha : head.headSha ?? originalSha;

  // The fix: every file changed between the reviewed head and the PR head.
  let fixFiles: PullRequestFile[] = [];
  const warnings: string[] = [];
  if (github?.compareCommits && originalSha && headSha && originalSha !== headSha) {
    try {
      fixFiles = (await github.compareCommits(context.repo.owner, context.repo.name, originalSha, headSha)).files;
    } catch (error) {
      warnings.push(`fix diff unavailable: ${describe(error)}`);
    }
  }
  const deleted = new Set(fixFiles.filter((f) => f.status === "removed").map((f) => f.filename));
  const refs = parseReferences(reply, { defaultPath: finding.path, knownPaths: [finding.path, ...fixFiles.map((f) => f.filename)] });

  const wanted = new Map<string, { anchors: number[]; roles: EvidenceRole[] }>();
  // Reserve the finding and the developer's citations before unrelated lines in a large patch.
  addSource(wanted, finding.path, "finding", rangeAnchors(finding.line, finding.endLine));
  for (const ref of refs) addSource(wanted, ref.path, "mentioned", rangeAnchors(ref.line, ref.endLine));
  for (const file of fixFiles) if (file.status !== "removed") addSource(wanted, file.filename, "fix", changedLines(file.patch));

  const bucket = bucketOf(ctx);
  const cache =
    bucket && SHA_RE.test(headSha)
      ? new SnapshotCache({ bucket, github: snapshotSource(github), owner: context.repo.owner, repo: context.repo.name })
      : null;
  const sources: EvidenceSource[] = await Promise.all(
    [...wanted.entries()].map(async ([path, entry]): Promise<EvidenceSource> => {
      const base = { path, anchors: entry.anchors, roles: entry.roles };
      if (deleted.has(path)) return { ...base, text: null, missingReason: "deleted by the fix" };
      if (!cache) return { ...base, text: null, missingReason: "no snapshot source" };
      try {
        const file = await cache.getFile(headSha, path);
        if (file.kind === "text") return { ...base, text: file.text };
        return { ...base, text: null, missingReason: file.kind };
      } catch (error) {
        return { ...base, text: null, missingReason: describe(error) };
      }
    }),
  );
  const windows: EvidenceWindow[] = buildEvidenceWindows(sources, { maxTokens: MAX_EVIDENCE_TOKENS });
  let fixDiff = "";
  for (const file of fixFiles) {
    const piece = `diff --git a/${file.previousFilename ?? file.filename} b/${file.filename} (${file.status})\n${file.patch ?? "(no textual diff)"}\n`;
    fixDiff += piece;
  }
  fixDiff = bounded(fixDiff, MAX_FIX_DIFF_TOKENS);

  const citations: ChatCitation[] = windows
    .filter((w) => w.status === "ok" && w.ranges.length > 0)
    .map((w, i) => {
      const first = w.ranges[0];
      const last = w.ranges[w.ranges.length - 1];
      return {
        id: `evidence-${i + 1}`,
        tool: "read_file",
        label: `${w.path}:${first?.startLine ?? 1}–${last?.endLine ?? 1}`,
        detail: w.roles.join(", "),
        href: `https://github.com/${context.repo.owner}/${context.repo.name}/blob/${headSha}/${w.path}#L${first?.startLine ?? 1}-L${last?.endLine ?? 1}`,
      };
    });

  let verdict: ParsedVerdict & { guarded?: boolean };
  let reasoning = "";
  const started = Date.now();
  if (!hasReadableEvidence(windows) && fixDiff.trim() === "") {
    verdict = {
      verdict: "unverifiable",
      explanation: `None of the files involved (${[...wanted.keys()].map((p) => `\`${p}\``).join(", ")}) could be read at the PR head.`,
    };
  } else {
    const { endpoint, model } = requireModel(context);
    const complete = completer(ctx, endpoint, "thread_reply", finding.reviewId);
    const request: LlmRequest = {
      model,
      messages: [
        { role: "system", content: VERIFY_SYSTEM_PROMPT },
        {
          role: "user",
          content: buildVerificationPrompt({
            finding: {
              path: finding.path,
              line: finding.line,
              ...(finding.endLine !== undefined ? { endLine: finding.endLine } : {}),
              title: finding.title,
              body: finding.body,
              severity: finding.severity,
              category: finding.category,
            },
            reply,
            dispute,
            replyAuthor: context.trigger?.author ?? "developer",
            originalSha,
            headSha,
            windows,
            fixDiff,
          }),
        },
      ],
      reasoningMode: "thinking",
      reasoningEffort: "medium",
      tools: [SUBMIT_VERDICT_TOOL],
      toolChoice: { name: SUBMIT_VERDICT },
      maxOutputTokens: getReviewRuntime().maxOutputTokens ?? 1_500,
      deadlineMs: 120_000,
    };
    const parsed = await readVerdictAnswer(complete, request, (text) => (reasoning = text));
    const evidence = parseReferences(parsed.explanation, { knownPaths: wanted.keys() });
    // In a dispute, developer mentions guide lookup. Only the model's citations can prove a counterexample.
    // For a claimed fix, still check every referenced part of the fix.
    const references = dispute ? evidence : [...refs, ...evidence];
    verdict = guardVerdict(parsed, { findingPath: finding.path, windows, deletedPaths: deleted, references });
    if (verdict.verdict === "fixed" && dispute && (!context.findingReview?.headSha || !evidence.some(e => e.line !== undefined))) {
      verdict = { verdict: "unverifiable", explanation: "The original review lacks a verifiable counterexample." };
    }
  }

  if (verdict.verdict === "unverifiable") {
    console.warn(
      `prunae: fix of finding ${finding._id} (${finding.path}:${finding.line}) is unverifiable; the thread stays open${
        warnings.length > 0 ? ` (${warnings.join("; ")})` : ""
      }`,
    );
  }
  // Anyone may argue with a finding, but only someone with write access can have it dismissed or remembered as rejected.
  const access = dispute ? await writeAccess(github, context.repo, context.trigger?.author ?? "") : "granted";
  const recorded = access !== "granted" ? null : await ctx.runMutation(internal.chat.recordVerification, {
    findingId: finding._id, verdict: verdict.verdict,
    ...(dispute ? { dispute: { actor: context.trigger?.author ?? "developer", reason: redactText(verdict.explanation).slice(0, 2000) } } : {}),
  });
  const response = !recorded
    ? `${verdict.explanation}\n\nKeeping this thread open: ${access === "denied" ? "only someone with write access can dismiss a finding" : "I couldn't check your write access"}. ` +
      "Someone with write access can reply `@prunae ignore` here."
    : dispute
    ? (verdict.verdict === "fixed" ? "I retract this finding. " : "Keeping this thread open. ") + verdict.explanation
    : renderVerdictReply(verdict, headSha || "unknown");
  return {
    text: redactText(response).slice(0, ANSWER_MAX_CHARS),
    status: "done",
    citations,
    ...(recorded ? { verdict: verdict.verdict } : {}),
    ...(reasoning.trim() ? { reasoning: redactText(reasoning.trim()).slice(0, 8_000) } : {}),
    reasoningMs: Date.now() - started,
    resolveThread: recorded?.resolved ?? false,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// GitHub delivery
// ---------------------------------------------------------------------------------------------------------------

function reactionTarget(context: RunContext): ReactionTarget | null {
  const id = context.message.triggerCommentId ?? context.trigger?.githubCommentId;
  if (id === undefined) return null;
  return { kind: context.thread.githubSource === "pull_request_review_comment" ? "review_comment" : "issue_comment", id };
}

async function react(github: ReviewGitHub | null, context: RunContext, content: ReactionContent): Promise<boolean> {
  const target = reactionTarget(context);
  if (!github?.addReaction || !target || context.thread.origin !== "github") return false;
  try {
    await github.addReaction(context.repo.owner, context.repo.name, target, content);
    return true;
  } catch (error) {
    console.warn(`prunae: reaction ${content} failed: ${describe(error)}`);
    return false;
  }
}

/** Posts `text` where the conversation happened: the inline thread, else the PR conversation. */
async function post(ctx: ActionCtx, github: ReviewGitHub | null, context: RunContext, text: string): Promise<number | null> {
  if (!github || context.thread.origin !== "github") return null;
  const { owner, name } = context.repo;
  const author = context.trigger?.author;
  try {
    if (context.thread.githubSource === "pull_request_review_comment" && context.thread.githubRootCommentId !== undefined) {
      if (!github.replyToReviewComment) return null;
      const posted = await github.replyToReviewComment(owner, name, context.thread.prNumber, context.thread.githubRootCommentId, text);
      await ctx.runMutation(internal.chat.recordPosted, { messageId: context.message._id, githubCommentId: posted.id });
      return posted.id;
    }
    if (!github.createIssueComment) return null;
    const body = author && author !== "dashboard" ? `@${author} ${text}` : text;
    const posted = await github.createIssueComment(owner, name, context.thread.prNumber, body);
    await ctx.runMutation(internal.chat.recordPosted, { messageId: context.message._id, githubCommentId: posted.id });
    return posted.id;
  } catch (error) {
    console.warn(`prunae: reply to ${context.repo.fullName}#${context.thread.prNumber} not posted: ${describe(error)}`);
    return null;
  }
}

async function resolveFindingThread(github: ReviewGitHub | null, context: RunContext): Promise<boolean> {
  const commentId = context.finding?.githubCommentId;
  if (!github?.listReviewThreads || !github.resolveReviewThread || commentId === undefined) return false;
  try {
    const threads = await github.listReviewThreads(context.repo.owner, context.repo.name, context.thread.prNumber);
    const thread = threads.find((t) => t.comments[0]?.databaseId === commentId || t.comments.some((c) => c.databaseId === commentId));
    if (!thread) return false;
    if (thread.isResolved) return true;
    return (await github.resolveReviewThread(thread.id)).isResolved;
  } catch (error) {
    console.warn(`prunae: review thread of finding ${context.finding?._id ?? "?"} not resolved: ${describe(error)}`);
    return false;
  }
}

export interface ChatRunSummary {
  status: "done" | "error" | "skipped" | "missing";
  mode?: ChatMode;
  posted?: boolean;
  githubCommentId?: number;
  verdict?: FixVerdict;
  threadResolved?: boolean;
  lookups?: number;
  priority?: number;
}

/** One answer (chat or verification), run as a chat-lane item of `llmPool`. */
export const runAgent = internalAction({
  args: { messageId: v.id("chatMessages"), stage: v.union(v.literal("chat"), v.literal("thread_reply")) },
  handler: async (ctx, { messageId, stage }): Promise<ChatRunSummary> => {
    const context = await loadRunContext(ctx, messageId);
    if (!context) return { status: "missing" };
    if (context.message.status !== "streaming") return { status: "skipped" };
    const github = await githubFor(ctx, context.repo);
    await react(github, context, "eyes");

    let outcome: AgentOutcome;
    try {
      const head = await pullRequestHead(github, context);
      outcome =
        context.message.kind === "verification"
          ? await runVerification(ctx, context, github, head)
          : await runChat(ctx, context, github, head, stage);
    } catch (error) {
      const message = describe(error);
      outcome = {
        text:
          error instanceof ChatSetupError
            ? `⚠️ I can't answer yet: ${message}. An org admin can fix this in the Prunae dashboard.`
            : `⚠️ Sorry — I couldn't finish this answer (${message}).`,
        status: "error",
        // A failed reply on a finding thread stays off GitHub, like an empty one; setup problems are still shown.
        ...(stage === "thread_reply" && !(error instanceof ChatSetupError) ? { silent: true } : {}),
        citations: [],
        error: message,
      };
    }

    await ctx.runMutation(internal.chat.completeMessage, {
      messageId,
      text: outcome.text,
      status: outcome.status,
      citations: outcome.citations,
      ...(outcome.reasoning !== undefined ? { reasoning: outcome.reasoning } : {}),
      ...(outcome.reasoningMs !== undefined ? { reasoningMs: outcome.reasoningMs } : {}),
      ...(outcome.verdict !== undefined ? { verdict: outcome.verdict } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    });

    const githubCommentId = outcome.silent ? null : await post(ctx, github, context, outcome.text);
    const threadResolved = outcome.resolveThread ? await resolveFindingThread(github, context) : false;
    if (githubCommentId !== null) await react(github, context, "rocket");
    return {
      status: outcome.status,
      mode: context.message.kind,
      posted: githubCommentId !== null,
      ...(githubCommentId !== null ? { githubCommentId } : {}),
      ...(outcome.verdict !== undefined ? { verdict: outcome.verdict, threadResolved } : {}),
      ...(outcome.lookups !== undefined ? { lookups: outcome.lookups } : {}),
      priority: LLM_PRIORITY.CHAT,
    };
  },
});

/** Posts a fixed notice (`@prunae ignore`) with 👀 / 🚀, no LLM involved. */
export const deliver = internalAction({
  args: { messageId: v.id("chatMessages") },
  handler: async (ctx, { messageId }): Promise<ChatRunSummary> => {
    const context = await loadRunContext(ctx, messageId);
    if (!context) return { status: "missing" };
    const github = await githubFor(ctx, context.repo);
    await react(github, context, "eyes");
    const githubCommentId = await post(ctx, github, context, context.message.text);
    if (githubCommentId !== null) await react(github, context, "rocket");
    return { status: "done", mode: context.message.kind, posted: githubCommentId !== null, ...(githubCommentId !== null ? { githubCommentId } : {}) };
  },
});
