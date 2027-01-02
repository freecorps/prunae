import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { DEGRADED_SYSTEM_PROMPT, SYSTEM_PASS_PROMPT, SECURITY_PASS_PROMPT } from "../src/review/prompts.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";
import { signGitHubPayload } from "../src/github/signature.ts";
import { correctionLink } from "../src/quality/corrections.ts";
import { sameArmConfig, setQualityRuntime } from "../src/quality/backtest.ts";
import { PEER_RULE_DRAFT_SYSTEM_PROMPT, peerCommentsFromGitHub, summarizeCommentBody } from "../src/quality/peerRecall.ts";

/** One logic pass with one lookup round per part: these scenarios script a single generation call per part. */
const SINGLE_PASS = { concernPasses: ["logic"], lookupRounds: 1, intentPass: false, fixRegressionPass: false } as const;


const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
/** A signed-in member of `shard`'s organization (test tokens: `user:<sub>|<email>|<name>|<org>`). */
const userOf = (shard: string) => ({
  authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});
const LLM_HOST = "https://llm.test/v1";
const MODEL_A = "deepseek-v4.1-flash";
const MODEL_B = "claude-sonnet-5-5";
const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const BASE_SHA = "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567";

let shardSeq = 0;
const newShard = (name: string) => `org:quality-${name}-${Date.now().toString(36)}-${++shardSeq}`;

// ---------------------------------------------------------------------------------------------------------------
// Ember RPC helpers
// ---------------------------------------------------------------------------------------------------------------

async function call(kind: "query" | "mutation", fn: string, args: unknown, shard: string) {
  const res = await SELF.fetch(`${BASE}/api/${kind}`, { method: "POST", headers: userOf(shard), body: JSON.stringify({ fn, args, shard }) });
  return { status: res.status, body: (await res.json()) as any };
}

async function ok(kind: "query" | "mutation", fn: string, args: unknown, shard: string): Promise<any> {
  const { status, body } = await call(kind, fn, args, shard);
  expect(status, JSON.stringify(body)).toBe(200);
  return body.value;
}

async function run(fn: string, args: unknown, shard: string): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: ADMIN, body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}

/** Runs a public, org-routed function through the admin API as a member of `shard`'s organization (`org` claim). */
async function memberResponse(fn: string, args: unknown, shard: string): Promise<any> {
  const as = { subject: "heitor", claims: { org: shard.replace(/^org:/, "") } };
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: ADMIN, body: JSON.stringify({ fn, args, shard, as }) });
  return res.json();
}

async function runAsMember(fn: string, args: unknown, shard: string): Promise<any> {
  const body = await memberResponse(fn, args, shard);
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}

async function insert(shard: string, table: string, doc: Record<string, unknown>): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/_ember/data/insert`, { method: "POST", headers: ADMIN, body: JSON.stringify({ shard, table, doc }) });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return typeof body.value === "string" ? body.value : body.value.id ?? body.value._id;
}

async function rows(shard: string, table: string): Promise<any[]> {
  const res = await SELF.fetch(`${BASE}/api/_ember/data/list?shard=${encodeURIComponent(shard)}&table=${table}&limit=200`, { headers: ADMIN });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value.page ?? body.value.rows ?? body.value;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 18_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function r2Json(key: string): Promise<any> {
  const object = await env.EMBER_FILES.get(key);
  expect(object, `R2 object ${key}`).not.toBeNull();
  return object!.json();
}

// ---------------------------------------------------------------------------------------------------------------
// A scripted OpenAI-compatible provider
// ---------------------------------------------------------------------------------------------------------------

const USAGE = { prompt_tokens: 1200, completion_tokens: 300, prompt_tokens_details: { cached_tokens: 200 }, completion_tokens_details: { reasoning_tokens: 40 } };

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function text(model: string, content: string): Response {
  return sse([
    { id: "t1", model, choices: [{ index: 0, delta: { role: "assistant", content } }] },
    { id: "t1", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: USAGE },
  ]);
}

function toolAnswer(model: string, name: string, args: unknown): Response {
  return sse([
    {
      id: "s1",
      model,
      choices: [
        {
          index: 0,
          delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_0", type: "function", function: { name, arguments: JSON.stringify(args) } }] },
        },
      ],
    },
    { id: "s1", model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: USAGE },
  ]);
}

const submit = (model: string, findings: unknown[]): Response => toolAnswer(model, "submit_review", { findings, summary: "done" });
const verdict = (model: string, args: Record<string, unknown>): Response => toolAnswer(model, "submit_verdict", args);

interface LlmCall {
  model: string;
  system: string;
  user: string;
  reasoningEffort: unknown;
  toolChoice: unknown;
  tools: string[];
}

function fakeLlm(script: (call: LlmCall) => Response) {
  const calls: LlmCall[] = [];
  const fetch: FetchLike = async (input, init) => {
    expect(input).toBe(`${LLM_HOST}/chat/completions`);
    const body = JSON.parse(String(init.body));
    const messages = body.messages as { role: string; content: string }[];
    const call: LlmCall = {
      model: body.model,
      system: messages[0]?.content ?? "",
      user: messages.find((m) => m.role === "user")?.content ?? "",
      reasoningEffort: body.reasoning_effort,
      toolChoice: body.tool_choice,
      tools: ((body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name),
    };
    calls.push(call);
    return script(call);
  };
  return { calls, fetch };
}

// ---------------------------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------------------------

async function setupOrg(shard: string, githubRepoId = 4242) {
  const repoId = await ok(
    "mutation",
    "repos:upsert",
    { githubRepoId, owner: "acme", name: "app", defaultBranch: "main", enabled: true, autoReview: true },
    shard,
  );
  const endpointId = await ok(
    "mutation",
    "endpoints:create",
    { name: "quality-llm", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 6 },
    shard,
  );
  await run("reviews:configurePipeline", { repoId, endpointId, reviewModel: MODEL_A, timeBudgetSeconds: 300 }, shard);
  return { repoId: repoId as string, endpointId: endpointId as string };
}

async function seedReview(shard: string, repoId: string, prNumber: number, findings: Record<string, unknown>[], diffKey?: string) {
  const reviewId = await insert(shard, "reviews", {
    repoId,
    prNumber,
    ...(diffKey ? { diffMode: "full", r2DiffKey: diffKey } : {}),
    prTitle: "Billing changes",
    prAuthor: "octo",
    baseSha: BASE_SHA,
    headSha: HEAD,
    trigger: "opened",
    status: "completed",
    verdict: "comment",
    filesChanged: 3,
    filesReviewed: 3,
    filesSkipped: 0,
    findingsPosted: findings.length,
    totalInputTokens: 0,
    totalCachedTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    startedAt: Date.now() - 60_000,
    completedAt: Date.now() - 30_000,
  });
  const ids: string[] = [];
  for (const f of findings) {
    ids.push(
      await insert(shard, "findings", {
        reviewId,
        repoId,
        prNumber,
        severity: "high",
        category: "correctness",
        confidence: 0.9,
        body: "",
        status: "posted",
        critiqueGrade: "proven",
        createdAt: Date.now() - 30_000,
        ...f,
      }),
    );
  }
  return { reviewId, findingIds: ids };
}

afterEach(() => {
  setReviewRuntime(null);
  setQualityRuntime(null);
});

// ---------------------------------------------------------------------------------------------------------------
// Peer recall (#25)
// ---------------------------------------------------------------------------------------------------------------

describe("peer recall", () => {
  it("scores Prunae against peer issues that led to code changes and proposes positive rules for misses", async () => {
    const shard = newShard("peer");
    const rewritten = "Flag tax or currency arithmetic in src/billing/** that is not rounded to whole cents before it is stored.";
    const llm = fakeLlm((c) => {
      expect(c.system).toBe(PEER_RULE_DRAFT_SYSTEM_PROMPT);
      expect(c.reasoningEffort === undefined || c.reasoningEffort === "none").toBe(true);
      return text(c.model, JSON.stringify({ rule: rewritten, pathGlob: "src/billing/**", rationale: "Two peers caught unrounded money math." }));
    });
    setReviewRuntime({ generation: SINGLE_PASS, llmFetch: llm.fetch });
    const { repoId } = await setupOrg(shard);
    const { findingIds } = await seedReview(shard, repoId, 12, [
      { path: "src/api/routes.ts", line: 2, title: "decodeURIComponent throws on malformed paths", body: "A malformed escape throws URIError and crashes the route." },
      { path: "src/log.ts", line: 3, title: "Request body logged in full", category: "privacy" },
    ]);

    const recorded = await ok(
      "mutation",
      "quality:recordPeerComments",
      {
        repoId,
        prNumber: 12,
        comments: [
          { source: "peer-alpha[bot]", sourceKind: "bot", sourceCommentId: "gh:1", path: "src/api/routes.ts", line: 3, summary: "decodeURIComponent will throw on a malformed path and crash the handler.", ledToCodeChange: true },
          { source: "peer-alpha[bot]", sourceKind: "bot", sourceCommentId: "gh:2", path: "src/billing/invoice.ts", line: 5, summary: "The tax total is never rounded to cents, so totals drift.", severity: "medium", ledToCodeChange: true },
          { source: "Human reviewers", sourceKind: "human", author: "octo", sourceCommentId: "gh:3", path: "src/billing/ledger.ts", line: 4, summary: "Ledger writes are not idempotent: a retried webhook records the invoice twice (data loss risk).", ledToCodeChange: true },
          { source: "Human reviewers", sourceKind: "human", author: "octo", sourceCommentId: "gh:4", path: "src/billing/tax.ts", line: 1, summary: "nit: rename RATE to TAX_RATE", ledToCodeChange: false },
        ],
      },
      shard,
    );
    expect(recorded).toEqual({ inserted: 4, updated: 0 });

    const outcome = await ok("mutation", "quality:evaluatePeerRecall", { repoId, prNumber: 12 }, shard);
    expect(outcome).toMatchObject({ issues: 3, recalled: 1, misses: 2, prunaeFindings: 2 });
    expect(outcome.recall).toBeCloseTo(1 / 3, 10);
    // Both misses sit in src/billing/: one proposal collects both.
    expect(outcome.proposalsCreated).toHaveLength(1);

    const entries = await rows(shard, "peerRecallEntries");
    const byComment = new Map(entries.map((e: any) => [e.sourceCommentId, e]));
    expect(byComment.get("gh:1").matchedFindingId).toBe(findingIds[0]);
    expect(byComment.get("gh:2").matchedFindingId).toBeUndefined();
    expect(byComment.get("gh:2").ruleProposalId).toBe(outcome.proposalsCreated[0]);
    expect(byComment.get("gh:3").ruleProposalId).toBe(outcome.proposalsCreated[0]);
    expect(byComment.get("gh:3").severity).toBe("high");
    expect(byComment.get("gh:4").ruleProposalId).toBeUndefined();

    const proposal = (await rows(shard, "learnedRules")).find((r: any) => r._id === outcome.proposalsCreated[0]);
    expect(proposal).toMatchObject({ source: "peer-recall", status: "pending", active: false, repoId, pathGlob: "src/billing/**", origin: "acme/app#12" });

    // The non-thinking rewrite lands on the still-untouched proposal.
    const drafted = await waitFor(
      async () => (await rows(shard, "learnedRules")).find((r: any) => r._id === outcome.proposalsCreated[0]),
      (r: any) => r.rule === rewritten,
    );
    expect(drafted).toMatchObject({ status: "pending", active: false });
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0]!.user).toContain("src/billing/invoice.ts");

    const history = await ok("query", "rules:history", { ruleId: outcome.proposalsCreated[0] }, shard);
    expect(history.map((h: any) => h.action).sort()).toEqual(["rule.drafted", "rule.proposed"]);
    const proposed = history.find((h: any) => h.action === "rule.proposed");
    expect(proposed.actor).toBe("system");
    expect(proposed.data).toMatchObject({ source: "peer-recall", misses: 2, pathGlob: "src/billing/**", severities: ["high", "medium"] });
    // The deterministic draft (written before the model answered) is a positive "flag X in Y" rule.
    expect(proposed.data.rule).toMatch(/^Flag issues like ".+" in src\/billing\/\*\*: /);

    // Re-evaluating links nothing twice and proposes nothing new.
    const again = await ok("mutation", "quality:evaluatePeerRecall", { repoId, prNumber: 12 }, shard);
    expect(again).toMatchObject({ issues: 3, recalled: 1, proposalsCreated: [] });
    expect((await rows(shard, "learnedRules")).filter((r: any) => r.source === "peer-recall")).toHaveLength(1);
    expect(await rows(shard, "peerRecallEvaluations")).toHaveLength(1);

    const report = await ok("query", "quality:listPeerRecall", {}, shard);
    expect(report.windowLabel).toBe("Last 30 days · 1 merged PR");
    expect(report.totals).toMatchObject({ prs: 1, issues: 3, recalled: 1 });
    expect(report.sources).toEqual([
      { id: "bot_peer_alpha", label: "peer-alpha[bot]", kind: "bot", reviewerKind: "bot", issues: 2, recalledByPrunae: 1, prunaeOnly: 1 },
      { id: "human", label: "Human reviewers", kind: "bot", reviewerKind: "human", issues: 1, recalledByPrunae: 0, prunaeOnly: 2 },
    ]);
    expect(report.misses.map((m: any) => [m.sourceId, m.path, m.severity, m.proposalId, m.repoFullName])).toEqual([
      ["human", "src/billing/ledger.ts", "high", outcome.proposalsCreated[0], "acme/app"],
      ["bot_peer_alpha", "src/billing/invoice.ts", "medium", outcome.proposalsCreated[0], "acme/app"],
    ]);
    expect(report.proposals).toEqual([
      { id: outcome.proposalsCreated[0], rule: rewritten, pathGlob: "src/billing/**", repoFullName: "acme/app", evidence: 2, projectedRecallGain: 2 / 3, status: "pending" },
    ]);
    expect(report.weekly).toHaveLength(1);
    expect(report.weekly[0]).toMatchObject({ repoFullName: "acme/app", prs: 1, issues: 3, recalled: 1 });

    // Approving the proposal in Rules shows up in the report.
    await ok("mutation", "rules:approve", { ruleId: outcome.proposalsCreated[0] }, shard);
    expect((await ok("query", "quality:listPeerRecall", {}, shard)).proposals[0].status).toBe("approved");
  });

  it("never proposes a rejected rule again after the model widened its glob, on rows from before the scope was stored too", async () => {
    const shard = newShard("scope");
    const llm = fakeLlm((c) => text(c.model, JSON.stringify({ rule: "Flag money arithmetic that is not rounded to whole cents.", pathGlob: "src/**", rationale: "r" })));
    setReviewRuntime({ generation: SINGLE_PASS, llmFetch: llm.fetch });
    const { repoId } = await setupOrg(shard);
    const evaluate = async (prNumber: number, path: string) => {
      await seedReview(shard, repoId, prNumber, []);
      await ok("mutation", "quality:recordPeerComments", { repoId, prNumber, comments: [
        { source: "p[bot]", sourceKind: "bot", sourceCommentId: `gh:${prNumber}`, path, line: 5, summary: "The tax total is never rounded to cents, so totals drift.", severity: "medium", ledToCodeChange: true },
      ] }, shard);
      return ok("mutation", "quality:evaluatePeerRecall", { repoId, prNumber }, shard);
    };
    const [ruleId] = (await evaluate(1, "src/billing/invoice.ts")).proposalsCreated;
    const [rewritten] = await waitFor(() => rows(shard, "learnedRules"), ([rule]) => rule.pathGlob === "src/**");
    expect(rewritten.proposalScope).toBe("src/billing/**");
    await ok("mutation", "rules:reject", { ruleId }, shard);
    expect(await evaluate(2, "src/billing/tax.ts")).toMatchObject({ proposalsCreated: [], proposalsLinked: [ruleId] });

    // A row from before the field: its first evidence tells the scope.
    const old = await insert(shard, "learnedRules", {
      repoId, pathGlob: "lib/**", rule: "Flag unbounded reads.", source: "peer-recall", active: false, status: "rejected", hitCount: 0, dismissCount: 0, createdAt: 1, updatedAt: 2,
    });
    await insert(shard, "peerRecallEntries", {
      repoId, prNumber: 1, path: "lib/db/read.ts", line: 1, sourceBot: "p[bot]", sourceKind: "bot", sourceCommentId: "gh:old", summary: "Unbounded read.", ledToCodeChange: true,
      ruleProposalId: old, createdAt: 1,
    });
    expect(await evaluate(3, "lib/db/write.ts")).toMatchObject({ proposalsCreated: [], proposalsLinked: [old] });
    const elsewhere = await evaluate(4, "lib/ui/button.ts");
    expect(elsewhere).toMatchObject({ proposalsLinked: [], proposalsCreated: [expect.any(String)] });
    // Its rewrite must not reach the next test's model.
    await waitFor(() => rows(shard, "learnedRules"), (all) => all.find((r: any) => r._id === elsewhere.proposalsCreated[0]).pathGlob === "src/**");
  });

  it("keeps the text of a comment that is one collapsed section", () => {
    const collapsed = "<details>\n<summary>⚠️ <b>Edge Case:</b> Requeue drops the `Map<string, number>`</summary>\n\nThe caller is left waiting.\n\n<sub><!-- bot:footer-start -->Was this helpful? React with 👍 / 👎<!-- bot:footer-end --></sub>\n\n</details>";
    const summary = "⚠️ Edge Case: Requeue drops the Map<string, number> The caller is left waiting.";
    expect(summarizeCommentBody(collapsed)).toBe(summary);
    expect(summarizeCommentBody(`**Line 158**\n\n${collapsed}`)).toBe(`Line 158 ${summary}`);
    // With a comment of its own, a collapsed section is still only detail.
    expect(summarizeCommentBody(`The total is never rounded.\n\n${collapsed}`)).toBe("The total is never rounded.");
    const comment = { id: 1, body: collapsed, path: "src/a.ts", line: null, originalLine: 3, inReplyToId: null, author: { login: "gitar-bot[bot]", type: "Bot" } };
    expect(peerCommentsFromGitHub([comment])).toMatchObject([{ source: "gitar-bot[bot]", summary, ledToCodeChange: true }]);
    expect(peerCommentsFromGitHub([{ ...comment, body: "<details></details>" }])).toEqual([]);
  });

  it("runs the post-merge workflow: collects outdated peer comments from GitHub and evaluates them", async () => {
    const shard = newShard("merge");
    const { repoId } = await setupOrg(shard, 5151);
    await seedReview(shard, repoId, 21, [{ path: "src/api/routes.ts", line: 2, title: "decodeURIComponent throws on malformed paths" }]);
    const comment = (id: number, login: string, type: string, path: string, line: number | null, body: string, inReplyToId: number | null = null) => ({
      id,
      nodeId: `C_${id}`,
      body,
      path,
      line,
      originalLine: 2,
      inReplyToId,
      author: { login, type },
      htmlUrl: `https://github.com/acme/app/pull/21#discussion_r${id}`,
      createdAt: "2026-12-10T00:00:00Z",
      commitId: HEAD,
      originalCommitId: BASE_SHA,
    });
    const llm = fakeLlm((c) => text(c.model, "not json"));
    setReviewRuntime({
      generation: SINGLE_PASS,
      github: () =>
        ({
          listPullRequestComments: async (owner: string, repo: string, pr: number) => {
            expect([owner, repo, pr]).toEqual(["acme", "app", 21]);
            return [
              comment(1, "peer-beta[bot]", "Bot", "src/api/routes.ts", null, "**Bug:** `decodeURIComponent` throws on a malformed path; wrap it."),
              comment(2, "peer-beta[bot]", "Bot", "src/billing/tax.ts", null, "Rounding: the tax total keeps fractional cents and corrupts ledger sums."),
              comment(3, "prunae[bot]", "Bot", "src/billing/tax.ts", null, "Prunae's own comment is never a peer issue."),
              comment(4, "octo", "User", "src/billing/tax.ts", 2, "Have you considered a constant here?"),
              comment(5, "octo", "User", "src/billing/tax.ts", null, "Agreed, fixed.", 2),
            ];
          },
        }) as any,
      llmFetch: llm.fetch,
    });

    const scheduled = await run("quality:schedulePeerRecall", { githubRepoId: 5151, prNumber: 21, delayMs: 0 }, shard);
    expect(scheduled.scheduled).toBe(true);
    const evaluation = await waitFor(
      async () => (await rows(shard, "peerRecallEvaluations"))[0],
      (e: any) => e !== undefined,
    );
    expect(evaluation).toMatchObject({ prNumber: 21, issues: 2, recalled: 1, misses: 1 });
    const entries = await rows(shard, "peerRecallEntries");
    expect(entries.map((e: any) => [e.sourceCommentId, e.sourceBot, e.ledToCodeChange]).sort()).toEqual([
      ["gh:1", "peer-beta[bot]", true],
      ["gh:2", "peer-beta[bot]", true],
      ["gh:4", "Human reviewers", false],
    ]);
    const proposals = (await rows(shard, "learnedRules")).filter((r: any) => r.source === "peer-recall");
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ status: "pending", active: false, pathGlob: "src/billing/**" });

    // A PR Prunae never reviewed has nothing to compare.
    expect(await run("quality:schedulePeerRecall", { githubRepoId: 5151, prNumber: 99, delayMs: 0 }, shard)).toEqual({ scheduled: false });
    // The proposal's rewrite must not reach the next test's model.
    await waitFor(async () => llm.calls.length, (calls) => calls === 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Paired A/B backtests (#26)
// ---------------------------------------------------------------------------------------------------------------

const INVOICE_DIFF = [
  "diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts",
  "index 1111111..2222222 100644",
  "--- a/src/billing/invoice.ts",
  "+++ b/src/billing/invoice.ts",
  "@@ -1,6 +1,7 @@",
  ' import { log } from "./log";',
  '+import { computeTax } from "./tax";',
  " ",
  " export function createInvoice(id: string, amount: number) {",
  "-  const total = amount;",
  "+  const total = amount + computeTax(amount);",
  "   return { id, total };",
  " }",
  "",
].join("\n");

const ROUTES_DIFF = [
  "diff --git a/src/api/routes.ts b/src/api/routes.ts",
  "index 3333333..4444444 100644",
  "--- a/src/api/routes.ts",
  "+++ b/src/api/routes.ts",
  "@@ -1,3 +1,4 @@",
  " export function route(path: string) {",
  "-  return path;",
  '+  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";',
  "+  return decodeURIComponent(path);",
  " }",
  "",
].join("\n");

const rounding = { path: "src/billing/invoice.ts", line: 5, severity: "high", category: "correctness", confidence: 0.9, title: "Tax total is not rounded to cents", body: "computeTax returns fractional cents.", evidence: "const total = amount + computeTax(amount);" };
const styleNoise = { path: "src/billing/invoice.ts", line: 2, severity: "low", category: "style", confidence: 0.6, title: "Import order is not alphabetical", body: "Sort imports.", evidence: 'import { computeTax } from "./tax";' };
const decode = { path: "src/api/routes.ts", line: 3, severity: "medium", category: "error-handling", confidence: 0.8, title: "decodeURIComponent throws URIError on malformed input", body: "Malformed escapes crash the route.", evidence: "return decodeURIComponent(path);" };
const tokenLeak = { path: "src/api/routes.ts", line: 2, severity: "critical", category: "security", confidence: 0.95, title: "Hard-coded GitHub token committed", body: "A credential is committed.", evidence: "const token = ..." };

describe("paired A/B backtests", () => {
  async function archive(shard: string, input: Record<string, unknown>) {
    return runAsMember("quality:archiveFixture", input, shard);
  }

  it("routes signed default-branch pushes and merged PR bodies to the original review", async () => {
    const org = "replaywebhook";
    const shard = "org:" + org;
    const repository = { id: 7400, full_name: org + "/app", default_branch: "main" };
    const installation = { id: 7401, account: { login: org, type: "Organization", id: 7402 } };
    async function webhook(event: string, extra: object) {
      const body = JSON.stringify({ repository, installation, sender: { login: "octo" }, ...extra });
      const result = await SELF.fetch(BASE + "/webhooks/github", { method: "POST", headers: {
        "content-type": "application/json", "x-github-event": event, "x-github-delivery": crypto.randomUUID(),
        "x-hub-signature-256": await signGitHubPayload("whsec_test_prunae", body),
      }, body });
      expect(result.status).toBe(202);
      return (await result.json() as { dispatch: unknown }).dispatch;
    }
    await webhook("installation", { action: "created", repositories: [repository] });
    const [repo] = await rows(shard, "repositories");
    const merge = async (number: number, sha: string, body = "") => webhook("pull_request", {
      action: "closed", pull_request: { number, merged: true, body, user: { login: "octo" }, merge_commit_sha: sha,
        base: { ref: "main", sha: BASE_SHA }, head: { sha: HEAD } },
    });
    const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40);
    await seedReview(shard, repo._id, 101, [], "diff-a");
    await seedReview(shard, repo._id, 102, [], "diff-b");
    await merge(101, a);
    await merge(102, b, "Fixes: " + a);
    const commits = [{ id: c, message: "This reverts commit " + b + "." }];
    expect(await webhook("push", { ref: "refs/heads/topic", commits })).toMatchObject({ kind: "ignored" });
    expect(await webhook("push", { ref: "refs/heads/main", commits })).toMatchObject({ kind: "corrections", recorded: 1 });
    const candidates = await ok("query", "quality:listCorrections", {}, shard);
    expect(candidates.map((x: any) => x.correction.kind).sort()).toEqual(["fix", "revert"]);
  });

  it("nominates explicit same-repository corrections once and requires a label before replay", async () => {
    const shard = newShard("revert");
    const { repoId } = await setupOrg(shard, 7300);
    const key = "diffs/" + shard + "/invoice.diff";
    await env.EMBER_FILES.put(key, INVOICE_DIFF);
    const { reviewId } = await seedReview(shard, repoId, 9, [], key);
    const merge = "b".repeat(40);
    const sha = "c".repeat(40);
    const link = correctionLink("Revert billing\n\nThis reverts commit " + merge + ".", sha);
    expect(link).toEqual({ original: merge, kind: "revert", sha });
    expect(correctionLink("Fixes: " + merge, sha)?.kind).toBe("fix");
    expect(correctionLink("fix billing " + merge, sha)).toBeNull();
    expect(correctionLink("Fixes: deadbee", sha)).toBeNull();
    expect(correctionLink("Fixes: " + sha, sha)).toBeNull();
    await run("quality:schedulePeerRecall", { githubRepoId: 7300, prNumber: 9, headSha: HEAD, mergeCommitSha: merge, delayMs: 0 }, shard);
    const record = (githubRepoId: number) => run("quality:recordCorrections", { githubRepoId, links: [link] }, shard);
    expect(await record(7301)).toBe(0);
    expect(await record(7300)).toBe(1);
    expect(await record(7300)).toBe(0);
    const pending = () => ok("query", "quality:listCorrections", {}, shard);
    expect(await pending()).toMatchObject([{ reviewId, mergeCommitSha: merge, correction: { sha, kind: "revert" } }]);
    expect(await rows(shard, "backtestFixtures")).toHaveLength(0);
    expect(await rows(shard, "learnedRules")).toHaveLength(0);
    const label = { path: rounding.path, line: 5, title: rounding.title };
    const archive = () => memberResponse("quality:archiveCorrection", { reviewId, groundTruth: [label] }, shard);
    const attempts = await Promise.all([archive(), archive()]);
    expect(attempts.filter(r => r.ok)).toHaveLength(1);
    const saved = attempts.find(r => r.ok).value;
    const objects = await env.EMBER_FILES.list({ prefix: "fixtures/" + shard.slice(4) + "/" });
    expect(objects.objects.map(o => o.key)).toEqual([saved.r2Key]);
    expect(await r2Json(saved.r2Key)).toMatchObject({ diff: INVOICE_DIFF, headSha: HEAD, groundTruth: [label] });
    expect(await pending()).toEqual([]);
    expect(await record(7300)).toBe(0);
  });

  it("runs both submit-only side passes on a multipart replay and bounds UTF-8 context", async () => {
    const shard = newShard("multipart");
    const llm = fakeLlm(c => submit(c.model, []));
    setReviewRuntime({ generation: SINGLE_PASS, llmFetch: llm.fetch, chunk: { maxPartTokens: 125 } });
    await setupOrg(shard);
    await archive(shard, { repoFullName: "Acme/App", prNumber: 70, headSha: HEAD, diff: INVOICE_DIFF + ROUTES_DIFF,
      files: [{ path: rounding.path, content: "字".repeat(9000) }], groundTruth: [] });
    const configA = { label: "A", model: MODEL_A, reasoning: "none", promptRevision: "current" };
    const runId = await ok("mutation", "quality:startBacktest",
      { configA, configB: { ...configA, pipeline: "staged", label: "B", model: MODEL_B }, fixtureKeys: [] }, shard);
    const done = await waitFor(
      async () => (await ok("query", "quality:listBacktests", {}, shard)).find((r: any) => r._id === runId),
      (r: any) => r?.status === "completed" || r?.status === "failed",
    );
    expect(done.error).toBeUndefined();
    const calls = llm.calls.filter(c => c.model === MODEL_B);
    expect(calls.every(c => !c.user.includes("字"))).toBe(true);
    for (const system of [SYSTEM_PASS_PROMPT, SECURITY_PASS_PROMPT]) {
      expect(calls.filter(c => c.system === system).map(c => c.tools)).toEqual([["submit_review"]]);
    }
  });

  it("archives partial diagnostics and spend without scoring a replay that hits the call limit", async () => {
    const shard = newShard("budget");
    const llm = fakeLlm(c => submit(c.model, []));
    setReviewRuntime({ generation: SINGLE_PASS, llmFetch: llm.fetch, chunk: { maxPartTokens: 125 } });
    await setupOrg(shard);
    const diff = Array.from({ length: 13 }, (_, i) => INVOICE_DIFF.replaceAll("invoice.ts", `invoice${i}.ts`)).join("");
    await archive(shard, { repoFullName: "Acme/App", prNumber: 71, headSha: HEAD, diff, files: [], groundTruth: [] });
    const configA = { label: "A", model: MODEL_A, reasoning: "none", promptRevision: "current" };
    const runId = await ok("mutation", "quality:startBacktest",
      { configA, configB: { ...configA, pipeline: "staged", label: "B", model: MODEL_B }, fixtureKeys: [] }, shard);
    const done = await waitFor(
      async () => (await ok("query", "quality:listBacktests", {}, shard)).find((r: any) => r._id === runId),
      (r: any) => r?.status === "completed" || r?.status === "failed",
    );
    expect(llm.calls.filter(c => c.model === MODEL_B)).toHaveLength(12);
    const report = await r2Json(done.r2ReportKey);
    const id = report.fixtures[0].id;
    expect(report.attempts[0].b.error).toBe("Replay budget exhausted");
    expect(report.scorecard.fixturesPaired).toBe(0);
    expect(report.scorecard.b.usd).toBeGreaterThan(0);
    expect(report.notes[id].b).toContain("interrupted after 12 calls");
    expect(report.notes[id].b).toContainEqual(expect.stringContaining("part=0 path="));
    expect(report.findings[id].b).toBeUndefined();
  });

  it("counts what a replay call cut off mid-stream used, once, in the ledger and the replay's spend", async () => {
    const shard = newShard("cut");
    const llm = fakeLlm((c) => c.model === MODEL_B
      ? new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "x".repeat(4_000) } }] })}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : submit(c.model, []));
    setReviewRuntime({ generation: SINGLE_PASS, llmFetch: llm.fetch });
    await setupOrg(shard);
    await archive(shard, { repoFullName: "Acme/App", prNumber: 72, headSha: HEAD, diff: INVOICE_DIFF, files: [], groundTruth: [] });
    const configA = { label: "A", model: MODEL_A, reasoning: "none", promptRevision: "current" };
    const runId = await ok("mutation", "quality:startBacktest", { configA, configB: { ...configA, label: "B", model: MODEL_B }, fixtureKeys: [] }, shard);
    const done = await waitFor(
      async () => (await ok("query", "quality:listBacktests", {}, shard)).find((r: any) => r._id === runId),
      (r: any) => r?.status === "completed" || r?.status === "failed",
    );
    const cut = (await rows(shard, "usageLedger")).filter((row) => row.outputTokens === 1_000);
    expect(cut).toHaveLength(llm.calls.filter((c) => c.model === MODEL_B).length);
    expect(cut.length).toBeGreaterThan(0);
    const { scorecard } = await r2Json(done.r2ReportKey);
    expect(scorecard.b.usd).toBeCloseTo(cut.reduce((n, row) => n + row.estimatedUsd, 0), 10);
  });

  it("pairs the same model in single and staged modes, scoring only publishable findings after critique", async () => {
    const shard = newShard("staged");
    const llm = fakeLlm(c => c.tools.includes("submit_verdict")
      ? verdict(c.model, c.user.includes(rounding.title)
        ? { verdict: "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: ["src/billing/invoice.ts:5"], reason: "Line 5" }
        : { verdict: "refuted", reachable: false, introduced_by_pr: true, actionable: false, deciding_lines: ["src/billing/invoice.ts:2"], reason: "Style" })
      : submit(c.model, [rounding, styleNoise]));
    setReviewRuntime({ generation: SINGLE_PASS, llmFetch: llm.fetch });
    await setupOrg(shard);
    await archive(shard, { repoFullName: "Acme/App", prNumber: 7, headSha: HEAD, diff: INVOICE_DIFF,
      files: [], groundTruth: [{ path: rounding.path, line: 5, severity: "high", category: "correctness", title: "Hidden label" }] });
    const configA = { label: "A", model: MODEL_A, reasoning: "none", promptRevision: "current" };
    const runId = await ok("mutation", "quality:startBacktest",
      { configA, configB: { ...configA, pipeline: "staged", label: "B" }, fixtureKeys: [] }, shard);
    const done = await waitFor(
      async () => (await ok("query", "quality:listBacktests", {}, shard)).find((r: any) => r._id === runId),
      (r: any) => r?.status === "completed" || r?.status === "failed",
    );
    expect(done.error).toBeUndefined();
    // Arm A: one call. Arm B: the part, then one fresh verification per draft.
    expect(llm.calls).toHaveLength(4);
    expect(llm.calls.every(c => !c.user.includes("Hidden label"))).toBe(true);
    expect(done.scoreA.falsePositives).toBe(1);
    expect(done.scoreB).toMatchObject({ truePositives: 1, falsePositives: 0 });
    expect(done.scoreB.usd).toBeGreaterThan(done.scoreA.usd);
  });

  it("archives sanitized fixtures to R2, replays both arms on the background lane and stores a paired report", async () => {
    const shard = newShard("bt");
    const llm = fakeLlm((c) => {
      expect(c.system).toBe(DEGRADED_SYSTEM_PROMPT);
      expect(c.tools).toEqual(["submit_review"]);
      expect(c.user).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
      const billing = c.user.includes("- src/billing/invoice.ts");
      if (c.model === MODEL_A) return submit(c.model, billing ? [rounding, styleNoise] : []);
      if (c.model === MODEL_B) return submit(c.model, billing ? [rounding] : [decode, tokenLeak]);
      throw new Error(`unexpected model ${c.model}`);
    });
    setReviewRuntime({ generation: SINGLE_PASS, llmFetch: llm.fetch });
    await setupOrg(shard);

    const billing = await archive(shard, {
      name: "invoice tax",
      repoFullName: "Acme/App",
      prNumber: 7,
      title: "Add tax to invoices",
      headSha: HEAD,
      baseSha: BASE_SHA,
      diff: INVOICE_DIFF,
      files: [
        { path: "src/billing/tax.ts", content: "export const RATE = 0.2;\nexport function computeTax(a: number) { return a * RATE; }\n" },
        { path: ".env", content: "STRIPE_KEY=sk_live_abcdefghijklmnopqrstuvwxyz" },
        { path: "config/deploy.pem", content: "-----BEGIN PRIVATE KEY-----" },
      ],
      groundTruth: [{ path: "src/billing/invoice.ts", line: 5, severity: "high", category: "correctness", title: "Invoice total not rounded to cents" }],
    });
    const routes = await archive(shard, {
      repoFullName: "acme/app",
      prNumber: 8,
      headSha: HEAD,
      diff: ROUTES_DIFF,
      groundTruth: [
        { path: "src/api/routes.ts", line: 3, severity: "medium", category: "error-handling", title: "decodeURIComponent can throw" },
        { path: "src/api/routes.ts", line: 2, severity: "critical", category: "security", title: "GitHub token hard-coded in source" },
      ],
    });
    expect(billing.r2Key).toMatch(/^fixtures\/quality-bt-[^/]+\/fx_[0-9a-f]{16}\/fixture\.json$/);
    expect(billing.notes).toEqual(["dropped sensitive file .env", "dropped sensitive file config/deploy.pem"]);

    const archived = await r2Json(billing.r2Key);
    expect(archived).toMatchObject({ version: 1, repoFullName: "acme/app", prNumber: 7, headSha: HEAD, name: "invoice tax" });
    expect(archived.files.map((f: any) => f.path)).toEqual(["src/billing/tax.ts"]);
    expect(archived.groundTruth).toEqual([{ id: "gt1", path: "src/billing/invoice.ts", line: 5, severity: "high", category: "correctness", title: "Invoice total not rounded to cents" }]);
    const routesArchived = await r2Json(routes.r2Key);
    expect(routesArchived.diff).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(routesArchived.name).toBe("acme/app#8");

    const fixtures = await ok("query", "quality:listFixtures", {}, shard);
    expect(fixtures.map((f: any) => [f.r2Key, f.groundTruth, f.filesCount])).toEqual([
      [routes.r2Key, 2, 1],
      [billing.r2Key, 1, 1],
    ]);

    const configA = { label: "Baseline", model: MODEL_A, reasoning: "none", promptRevision: "prompts@2026.12" };
    const configB = { label: "Candidate", model: MODEL_B, reasoning: "high", promptRevision: "prompts@2026.12" };

    // Validation: identical arms, unknown fixtures.
    const same = await call("mutation", "quality:startBacktest", { configA, configB: { ...configA, label: "Copy" }, fixtureKeys: [] }, shard);
    expect(same.status).not.toBe(200);
    expect(JSON.stringify(same.body)).toContain("identical");
    const unknown = await call("mutation", "quality:startBacktest", { configA, configB, fixtureKeys: ["fixtures/nope/fixture.json"] }, shard);
    expect(unknown.status).not.toBe(200);
    expect(JSON.stringify(unknown.body)).toContain("Unknown fixture");

    const runId = await ok("mutation", "quality:startBacktest", { configA, configB, fixtureKeys: [billing.r2Key, routes.r2Key] }, shard);
    const done = await waitFor(
      async () => (await ok("query", "quality:listBacktests", {}, shard)).find((r: any) => r._id === runId),
      (r: any) => r?.status === "completed" || r?.status === "failed",
    );
    expect(done.error).toBeUndefined();
    expect(done).toMatchObject({ name: "bt-0001", status: "completed", progress: { done: 2, total: 2 }, configA, configB, fixturesPaired: 2, fixturesSkipped: 0 });

    // Both arms ran against both R2 fixtures, on the configured models and efforts.
    expect(llm.calls.filter((c) => c.model === MODEL_A)).toHaveLength(2);
    expect(llm.calls.filter((c) => c.model === MODEL_B)).toHaveLength(2);
    expect(llm.calls.filter((c) => c.model === MODEL_B).every((c) => c.reasoningEffort === "high")).toBe(true);

    // A: 1 TP + 1 FP on billing, nothing on routes → P 0.5, R 1/3. B: 3 TP, 0 FP → P 1, R 1.
    expect(done.scoreA).toMatchObject({ truePositives: 1, falsePositives: 1, falseNegatives: 2, precision: 0.5 });
    expect(done.scoreA.recall).toBeCloseTo(1 / 3, 10);
    expect(done.scoreB).toMatchObject({ truePositives: 3, falsePositives: 0, falseNegatives: 0, precision: 1, recall: 1, f1: 1 });
    expect(done.scoreA.usd).toBeGreaterThan(0);
    expect(done.scoreB.planCredits).toBeGreaterThan(0);
    expect(done.deltas.matrix).toEqual({ matched: { tp: 1, fp: 0 }, new: { tp: 2, fp: 0 }, dropped: { tp: 0, fp: 1 } });
    expect(done.verdict).toMatch(/^Candidate beats Baseline on F1/);
    expect(done.diff.map((r: any) => `${r.kind}/${r.truth}/${r.severity}/${r.path}:${r.line}`)).toEqual([
      "new/tp/critical/src/api/routes.ts:2",
      "new/tp/medium/src/api/routes.ts:3",
      "dropped/fp/low/src/billing/invoice.ts:2",
      "matched/tp/high/src/billing/invoice.ts:5",
    ]);
    const billingRow = done.fixtures.find((f: any) => f.r2Key === billing.r2Key);
    expect(billingRow).toMatchObject({ repoFullName: "acme/app", prNumber: 7, groundTruth: 1, a: { found: 2, matched: 1 }, b: { found: 1, matched: 1 } });
    expect(done.diff.every((r: any) => done.fixtures.some((f: any) => f.id === r.fixtureId))).toBe(true);

    // The full paired report and each arm's replay are in R2; the row only holds the key.
    expect(done.r2ReportKey).toBe(`backtests/${shard.slice(4)}/${runId}/report.json`);
    const report = await r2Json(done.r2ReportKey);
    expect(report.scorecard.verdict).toBe(done.verdict);
    expect(report.scorecard.a).toEqual(done.scoreA);
    expect(report.fixtures).toHaveLength(2);
    expect(report.findings[billingRow.id].a).toHaveLength(2);
    const armRecord = await r2Json(`backtests/${shard.slice(4)}/${runId}/arms/${billingRow.id}/b.json`);
    expect(armRecord).toMatchObject({ arm: "b", found: 1, matched: 1, config: configB });

    // Every arm call was accounted on the ledger under the `backtest` stage.
    const ledger = (await rows(shard, "usageLedger")).filter((r: any) => r.stage === "backtest");
    expect(ledger).toHaveLength(4);

    // The workflow ends just after its last step completes the run.
    await waitFor(() => ok("query", "quality:getBacktest", { runId }, shard), (detail) => detail.workflow.status === "completed");
  });

  it("uses an injected arm runner, defaults to every fixture, and fails a run no fixture paired", async () => {
    const shard = newShard("inject");
    await setupOrg(shard);
    const fixture = await runAsMember(
      "quality:archiveFixture",
      { repoFullName: "acme/app", prNumber: 9, headSha: HEAD, diff: INVOICE_DIFF, groundTruth: [{ path: "src/billing/invoice.ts", line: 5, title: "Total not rounded" }] },
      shard,
    );
    const seen: string[] = [];
    setQualityRuntime({
      runArm: async ({ arm, config, fixture: bundle }) => {
        seen.push(`${arm}:${config.model}:${bundle.prNumber}`);
        if (arm === "b") throw new Error("candidate endpoint exploded");
        return { findings: [{ path: "src/billing/invoice.ts", line: 5, severity: "high", category: "correctness", title: "Total is not rounded", body: "", confidence: 0.9 }], latencyMs: 1234, usd: 0.5, planCredits: 2 };
      },
    });
    const runId = await ok(
      "mutation",
      "quality:startBacktest",
      {
        configA: { label: "A", model: MODEL_A, reasoning: "none", promptRevision: "v1" },
        configB: { label: "B", model: MODEL_A, reasoning: "none", promptRevision: "v2" },
        fixtureKeys: [],
      },
      shard,
    );
    const done = await waitFor(
      async () => (await ok("query", "quality:listBacktests", {}, shard)).find((r: any) => r._id === runId),
      (r: any) => r?.status === "completed" || r?.status === "failed",
    );
    expect(seen.sort()).toEqual([`a:${MODEL_A}:9`, `b:${MODEL_A}:9`]);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("no fixture was replayed by both arms");
    expect(done.progress).toEqual({ done: 1, total: 1 });
    expect(done.fixtures[0]).toMatchObject({ r2Key: fixture.r2Key, a: { found: 1, matched: 1, latencyMs: 1234, usd: 0.5 } });
    expect(done.fixtures[0].errorB).toContain("candidate endpoint exploded");
    expect(done.r2ReportKey).toBeDefined();
    expect((await r2Json(done.r2ReportKey)).scorecard.fixturesPaired).toBe(0);
  });

  it("keeps a settled arm's spend when a failed concurrent attempt replaced its archived result", async () => {
    const shard = newShard("stale");
    await setupOrg(shard);
    await runAsMember(
      "quality:archiveFixture",
      { repoFullName: "acme/app", prNumber: 9, headSha: HEAD, diff: INVOICE_DIFF, groundTruth: [] },
      shard,
    );
    setQualityRuntime({
      runArm: async ({ arm }) => {
        if (arm === "b") {
          // A failed duplicate attempt of arm A archives its partial notes over A's completed result.
          const key = await waitFor(
            async () => (await env.EMBER_FILES.list({ prefix: "backtests/" })).objects.map((o) => o.key)
              .find((k) => k.includes(shard.slice(4)) && k.endsWith("/a.json")),
            (k) => k !== undefined,
          );
          await env.EMBER_FILES.put(key!, JSON.stringify({ error: "interrupted duplicate", notes: [] }));
        }
        return { findings: [], latencyMs: 40, usd: arm === "a" ? 0.5 : 0.25, planCredits: 1 };
      },
    });
    const config = { label: "A", model: MODEL_A, reasoning: "none", promptRevision: "v1" };
    const runId = await ok("mutation", "quality:startBacktest", { configA: config, configB: { ...config, label: "B", promptRevision: "v2" }, fixtureKeys: [] }, shard);
    const done = await waitFor(
      async () => (await ok("query", "quality:listBacktests", {}, shard)).find((r: any) => r._id === runId),
      (r: any) => r?.status === "completed" || r?.status === "failed",
    );
    const report = await r2Json(done.r2ReportKey);
    expect(report.scorecard.fixturesSkipped).toBe(1);
    expect(report.scorecard.a.usd).toBe(0.5);
    expect(report.scorecard.b.usd).toBe(0.25);
  });

  it("refuses a backtest with no archived fixture", async () => {
    const shard = newShard("empty");
    await setupOrg(shard);
    const res = await call(
      "mutation",
      "quality:startBacktest",
      {
        configA: { label: "A", model: MODEL_A, reasoning: "none", promptRevision: "v1" },
        configB: { label: "B", model: MODEL_B, reasoning: "low", promptRevision: "v1" },
        fixtureKeys: [],
      },
      shard,
    );
    expect(res.status).not.toBe(200);
    expect(JSON.stringify(res.body)).toContain("at least one fixture");
  });
});

describe("sameArmConfig", () => {
  const arm = { label: "a", model: "deepseek-v4.1-flash", reasoning: "none" as const, promptRevision: "r1" };
  it("tells staged arms apart by their verification model, defaulting to the review model", () => {
    const staged = { ...arm, pipeline: "staged" as const };
    expect(sameArmConfig(staged, { ...staged, critiqueModel: "minimax-m4" })).toBe(false);
    expect(sameArmConfig(staged, { ...staged, critiqueModel: " deepseek-v4.1-flash " })).toBe(true);
    expect(sameArmConfig({ ...staged, critiqueModel: "minimax-m4" }, { ...staged, critiqueModel: "minimax-m4" })).toBe(true);
  });
  it("ignores the verification model on single-pass arms", () => {
    expect(sameArmConfig(arm, { ...arm, critiqueModel: "minimax-m4" })).toBe(true);
  });
});
