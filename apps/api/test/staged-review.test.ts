import { manifest } from "./manifest.ts";
import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { GitHubClient } from "../src/github/client.ts";
import { BudgetTracker, planReviewBudget, resolveBudgetSettings } from "../src/review/budget.ts";
import { RECHECK_SYSTEM_PROMPT, VERIFY_SYSTEM_PROMPT, verificationNeedMs } from "../src/review/critique.ts";
import { DEGRADED_SYSTEM_PROMPT, PART_SYSTEM_PROMPT, SECURITY_PASS_PROMPT, SYSTEM_PASS_PROMPT } from "../src/review/prompts.ts";
import { setReviewRuntime, type ReviewRuntime } from "../src/review/runtime.ts";
import { parseSubmitReview } from "../src/review/tools.ts";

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
const MODEL = "deepseek-v4.1-flash";
const GH_TOKEN = "ghs_stagedreviewtoken0123456789";
const HEAD = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const BASE_SHA = "0f1e2d3c4b5a69788796a5b4c3d2e1f001234567";
const PR = 7;

// ---------------------------------------------------------------------------------------------------------------
// Ember RPC helpers
// ---------------------------------------------------------------------------------------------------------------

async function ok(kind: "query" | "mutation", fn: string, args: unknown, shard: string): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/${kind}`, { method: "POST", headers: userOf(shard), body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as any;
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.value;
}

async function run(fn: string, args: unknown, shard: string): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: ADMIN, body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}

async function waitForReview(shard: string, reviewId: string, timeoutMs = 18_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await ok("query", "reviews:get", { reviewId }, shard);
    if (["completed", "failed", "canceled"].includes(value.review.status)) return value;
    if (Date.now() > deadline) throw new Error(`review did not finish: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function r2Text(key: string): Promise<string> {
  const object = await env.EMBER_FILES.get(key);
  expect(object, `R2 object ${key}`).not.toBeNull();
  return object!.text();
}

// ---------------------------------------------------------------------------------------------------------------
// A small repository and its PR
// ---------------------------------------------------------------------------------------------------------------

const HEAD_FILES: Record<string, string> = {
  "src/billing/invoice.ts": [
    'import { log } from "./log";',
    'import { computeTax } from "./tax";',
    "",
    "export function createInvoice(id: string, amount: number) {",
    "  const total = amount + computeTax(amount);",
    "  return { id, total };",
    "}",
    "",
  ].join("\n"),
  "src/billing/tax.ts": ["export const RATE = 0.2;", "", "export function computeTax(amount: number): number {", "  return amount * RATE;", "}", ""].join("\n"),
  "src/billing/ledger.ts": [
    'import { createInvoice } from "./invoice";',
    "",
    "export function record(id: string, amount: number) {",
    "  return createInvoice(id, amount).total;",
    "}",
    "",
  ].join("\n"),
  "src/billing/log.ts": "export function log(message: string) {\n  console.log(message);\n}\n",
  "src/api/routes.ts": "export function route(path: string) {\n  return decodeURIComponent(path);\n}\n",
  "package-lock.json": '{ "lockfileVersion": 3 }\n',
};

const BASE_FILES: Record<string, string> = {
  ...HEAD_FILES,
  "src/billing/invoice.ts": [
    'import { log } from "./log";',
    "",
    "export function createInvoice(id: string, amount: number) {",
    "  const total = amount;",
    "  return { id, total };",
    "}",
    "",
  ].join("\n"),
  "src/api/routes.ts": "export function route(path: string) {\n  return path;\n}\n",
  "package-lock.json": '{ "lockfileVersion": 2 }\n',
};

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
  "@@ -1,3 +1,3 @@",
  " export function route(path: string) {",
  "-  return path;",
  "+  return decodeURIComponent(path);",
  " }",
  "",
].join("\n");

const LOCK_DIFF = [
  "diff --git a/package-lock.json b/package-lock.json",
  "index 5555555..6666666 100644",
  "--- a/package-lock.json",
  "+++ b/package-lock.json",
  "@@ -1 +1 @@",
  '-{ "lockfileVersion": 2 }',
  '+{ "lockfileVersion": 3 }',
  "",
].join("\n");

function utf8Base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

interface GitHubCall {
  method: string;
  path: string;
  body: unknown;
}

function fakeGitHub(diff: string) {
  const calls: GitHubCall[] = [];
  const reviewComments: { path: string; body: string }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null;
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    const headers = new Headers(init.headers);
    const prefix = "/repos/acme/app";
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
    if (path.endsWith("/files")) return json(manifest(diff));
    if (path === `/pulls/${PR}`) {
      if ((headers.get("accept") ?? "").includes("diff")) return new Response(diff, { status: 200 });
      return json({
        id: 1,
        node_id: "PR_1",
        number: PR,
        title: "Add tax to invoices",
        body: "Adds tax.",
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        html_url: `https://github.com/acme/app/pull/${PR}`,
        user: { login: "octo", type: "User" },
        base: { ref: "main", sha: BASE_SHA, repo: { full_name: "acme/app" } },
        head: { ref: "feat/tax", sha: HEAD, repo: { full_name: "acme/app" } },
        labels: [],
        additions: 4,
        deletions: 3,
        changed_files: manifest(diff).length,
        commits: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-02T00:00:00Z",
      });
    }
    if (path.startsWith("/contents/")) {
      const file = decodeURIComponent(path.slice("/contents/".length));
      const ref = url.searchParams.get("ref");
      const text = (ref === HEAD ? HEAD_FILES : ref === BASE_SHA ? BASE_FILES : {})[file];
      if (text === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", path: file, sha: `blob-${file}`, size: text.length, encoding: "base64", content: utf8Base64(text) });
    }
    if (path.startsWith("/git/trees/")) {
      return json({
        sha: HEAD,
        truncated: false,
        tree: Object.entries(HEAD_FILES).map(([p, text]) => ({ path: p, mode: "100644", type: "blob", sha: `blob-${p}`, size: text.length })),
      });
    }
    if (path === "/check-runs" && method === "POST") {
      return json({ id: 9001, name: "prunae/review", head_sha: HEAD, status: "in_progress", conclusion: null, html_url: null, details_url: null }, 201);
    }
    if (path === `/pulls/${PR}/reviews` && method === "POST") {
      const submitted = body as { event: string; body: string; comments?: { path: string; body: string }[] };
      reviewComments.splice(0, reviewComments.length, ...(submitted.comments ?? []));
      return json({ id: 777, node_id: "PRR_1", state: submitted.event === "APPROVE" ? "APPROVED" : "COMMENTED", body: submitted.body, commit_id: HEAD, html_url: "https://github.com/acme/app/pull/7#review-777", submitted_at: "2026-12-02T00:00:00Z" });
    }
    if (path === `/pulls/${PR}/reviews/777/comments`) {
      return json(
        reviewComments.map((c, i) => ({ id: 5001 + i, node_id: `PRRC_${i}`, body: c.body, path: c.path, in_reply_to_id: null, user: { login: "prunae[bot]", type: "Bot" }, html_url: "https://github.com/acme/app/pull/7#discussion", created_at: "2026-12-02T00:00:00Z" })),
      );
    }
    if (path === "/check-runs/9001" && method === "PATCH") {
      return json({ id: 9001, name: "prunae/review", head_sha: HEAD, status: "completed", conclusion: "neutral", html_url: null, details_url: null });
    }
    return json({ message: `unexpected ${method} ${url.pathname}` }, 404);
  };
  return { calls, fetch };
}

// ---------------------------------------------------------------------------------------------------------------
// A scripted LLM provider
// ---------------------------------------------------------------------------------------------------------------

const USAGE = {
  prompt_tokens: 1000,
  completion_tokens: 200,
  prompt_tokens_details: { cached_tokens: 400 },
  completion_tokens_details: { reasoning_tokens: 50 },
};

type CallKind = "turn1" | "turn2" | "degraded" | "system" | "security" | "critique";
type PartName = "billing" | "api" | null;

interface LlmCall {
  kind: CallKind;
  part: PartName;
  /** 1-based count of HTTP requests of this (kind, part), hedges included. */
  nth: number;
  reasoningEffort: unknown;
  tools: string[];
  toolChoice: unknown;
  messages: { role: string; content: string | null; tool_call_id?: string; tool_calls?: unknown[] }[];
}

interface ToolCallSpec {
  id?: string;
  name: string;
  args: unknown;
}

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolCalls(calls: ToolCallSpec[], text = ""): Response {
  return sse([
    {
      id: "c1",
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            ...(text ? { content: text } : {}),
            tool_calls: calls.map((c, i) => ({
              index: i,
              id: c.id ?? `call_${i}`,
              type: "function",
              function: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) },
            })),
          },
        },
      ],
    },
    { id: "c1", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: USAGE },
  ]);
}

function submit(findings: unknown[], summary = "ok"): Response {
  return toolCalls([{ name: "submit_review", args: { findings, summary } }]);
}

/** Verifier answer for the one finding of the call: confirmed unless `extra` says otherwise. */
function gradeAll(_call: LlmCall, extra: Record<string, unknown> = {}): Response {
  const args = { verdict: "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: ["src/billing/invoice.ts:5"], reason: "line 5 shows it", ...extra };
  return toolCalls([{ name: "submit_verdict", args }]);
}

/** Never answers; rejects when the client aborts (deadline or lost hedge). */
function hang(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
  });
}

function classify(body: any): Omit<LlmCall, "nth"> {
  const messages = body.messages as LlmCall["messages"];
  const system = messages[0]?.content ?? "";
  const user = messages.find((m) => m.role === "user")?.content ?? "";
  const kind: CallKind =
    system === PART_SYSTEM_PROMPT
      ? messages.some((m) => m.role === "tool")
        ? "turn2"
        : "turn1"
      : system === DEGRADED_SYSTEM_PROMPT
        ? "degraded"
        : system === SYSTEM_PASS_PROMPT
          ? "system"
          : system === SECURITY_PASS_PROMPT
            ? "security"
            : system === VERIFY_SYSTEM_PROMPT || system === RECHECK_SYSTEM_PROMPT
              ? "critique"
              : (() => {
                throw new Error(`unknown prompt: ${system.slice(0, 60)}`);
              })();
  const part: PartName =
    kind === "system" || kind === "security" || kind === "critique"
      ? null
      : user.includes("- src/billing/invoice.ts")
        ? "billing"
        : user.includes("- src/api/routes.ts")
          ? "api"
          : null;
  return {
    kind,
    part,
    reasoningEffort: body.reasoning_effort,
    tools: ((body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name),
    toolChoice: body.tool_choice,
    messages,
  };
}

type Script = (call: LlmCall, signal: AbortSignal | null | undefined) => Response | Promise<Response>;

function fakeLlm(script: Script) {
  const calls: LlmCall[] = [];
  const fetch: FetchLike = async (input, init) => {
    expect(input).toBe(`${LLM_HOST}/chat/completions`);
    const call = classify(JSON.parse(String(init.body)));
    const nth = calls.filter((c) => c.kind === call.kind && c.part === call.part).length + 1;
    const full = { ...call, nth };
    calls.push(full);
    return script(full, init.signal);
  };
  const of = (kind: CallKind, part: PartName = null) => calls.filter((c) => c.kind === kind && c.part === part);
  return { calls, fetch, of };
}

// ---------------------------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------------------------

interface Setup {
  shard: string;
  diff: string;
  timeBudgetSeconds: number;
  runtime: Partial<ReviewRuntime>;
  script: Script;
  /** Endpoint overrides (`maxConcurrency` 8 by default). */
  endpoint?: { maxConcurrency?: number; headroomSlots?: number };
  /** Wraps the fake provider (to observe or answer calls the script does not classify). */
  wrapLlm?: (fetch: FetchLike) => FetchLike;
  /** Also create a `spare-llm` endpoint at `${LLM_HOST}/spare` and make it the review endpoint's fallback. */
  fallback?: boolean;
  startExhausted?: boolean;
}

async function startReview(setup: Setup) {
  const github = fakeGitHub(setup.diff);
  const llm = fakeLlm(setup.script);
  setReviewRuntime({
    generation: SINGLE_PASS,
    github: () => new GitHubClient({ auth: { token: GH_TOKEN }, fetch: github.fetch, sleep: async () => undefined }),
    llmFetch: setup.wrapLlm ? setup.wrapLlm(llm.fetch) : llm.fetch,
    ...setup.runtime,
  });
  const repoId = await ok(
    "mutation",
    "repos:upsert",
    { githubRepoId: 4242, owner: "acme", name: "app", defaultBranch: "main", enabled: true, autoReview: true },
    setup.shard,
  );
  const spareId = setup.fallback || setup.startExhausted
    ? await ok("mutation", "endpoints:create", { name: "spare-llm", provider: "opendesign", baseUrl: `${LLM_HOST}/spare`, secretRef: "", maxConcurrency: 2, headroomSlots: 1 }, setup.shard)
    : undefined;
  const endpointId = await ok(
    "mutation",
    "endpoints:create",
    {
      name: "review-llm",
      provider: "opendesign",
      baseUrl: LLM_HOST,
      secretRef: "",
      maxConcurrency: 8,
      ...setup.endpoint,
      ...(spareId !== undefined ? { fallbackEndpointId: spareId } : {}),
    },
    setup.shard,
  );
  await run(
    "reviews:configurePipeline",
    { repoId, endpointId, reviewModel: MODEL, timeBudgetSeconds: setup.timeBudgetSeconds },
    setup.shard,
  );
  if (setup.startExhausted) await run("endpoints:markExhausted", { endpointId, until: Date.now() + 60_000 }, setup.shard);
  const { reviewId } = await ok(
    "mutation",
    "reviews:enqueue",
    { repoId, prNumber: PR, prTitle: "Add tax", prAuthor: "octo", baseSha: BASE_SHA, headSha: HEAD, trigger: "manual" },
    setup.shard,
  );
  return { reviewId: reviewId as string, repoId, endpointId, github, llm };
}

const twoPartChunk = { maxPartTokens: 150 };

const billingFinding = {
  path: "src/billing/invoice.ts",
  line: 5,
  severity: "high",
  category: "correctness",
  confidence: 0.9,
  title: "Tax is added to totals without rounding",
  body: "computeTax returns amount * 0.2 unrounded, so totals carry fractional cents.",
  evidence: "const total = amount + computeTax(amount);",
};

afterEach(() => {
  setReviewRuntime(null);
});

// ---------------------------------------------------------------------------------------------------------------

describe("staged review workflow", () => {
  it("single part: Turn 1 submits at once (hedged stream), no side passes, diff + trace in R2, usage rolled up", async () => {
    const shard = "org:staged-one-turn";
    const { reviewId, github, llm } = await startReview({
      shard,
      diff: INVOICE_DIFF + LOCK_DIFF,
      // Simulate admission six minutes after enqueue, beyond the old absolute deadline.
      timeBudgetSeconds: 300,
      runtime: { now: () => Date.now() + 360_000, budget: { hedgeAfterSeconds: 0.15 } },
      script: (call, signal) => {
        if (call.kind === "critique") return gradeAll(call);
        if (call.kind === "turn1" && call.nth === 1) return hang(signal); // the primary stalls: the hedge wins
        if (call.kind === "turn1") {
          return toolCalls([{ name: "submit_review", args: { findings: [billingFinding], summary: "Adds tax." } }], "key sk-live-0123456789abcdefghijkl");
        }
        throw new Error(`unexpected ${call.kind}`);
      },
    });

    const { review, parts, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({
      status: "completed",
      verdict: "request_changes",
      filesChanged: 2,
      filesReviewed: 1,
      filesSkipped: 0,
      githubCheckRunId: 9001,
      githubReviewId: 777,
      findingsPosted: 1,
      // Review part + one verifier call.
      totalInputTokens: 2000,
      totalCachedTokens: 800,
      totalOutputTokens: 400,
      totalReasoningTokens: 100,
    });
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      partIndex: 0,
      files: ["src/billing/invoice.ts"],
      status: "completed",
      hedged: true,
      degraded: false,
      lookupCalls: 0,
      findingsDrafted: 1,
    });
    expect(parts[0].durationMs).toBeGreaterThan(0);
    expect(parts[0]).not.toHaveProperty("error");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      path: "src/billing/invoice.ts",
      line: 5,
      severity: "high",
      status: "posted",
      critiqueGrade: "proven",
      githubCommentId: 5001,
      confidence: 0.9,
      r2EvidenceKey: `traces/staged-one-turn/${reviewId}/parts/0/trace.json`,
    });

    // Turn 1: all lookup tools plus submit_review; hedged once. No whole-PR or security pass for 1 part. DeepSeek's
    // profile runs open-ended review turns without thinking (it never converges there); the verifier still thinks.
    const turn1 = llm.of("turn1", "billing");
    expect(turn1).toHaveLength(2);
    expect(turn1[0]).toMatchObject({ reasoningEffort: "none", tools: ["read_file", "search_files", "find_usages", "submit_review"] });
    expect(llm.of("critique")[0]!.reasoningEffort).toBe("high");
    expect(llm.calls.map((c) => c.kind)).toEqual(["turn1", "turn1", "critique"]);
    expect(llm.calls.find((c) => c.kind === "critique")?.reasoningEffort).toBe("high");
    // The prompt carried the numbered diff and the Context Pack (the tax helper's definition).
    const user = turn1[0]!.messages[1]!.content!;
    expect(user).toContain("+import { computeTax }");
    expect(user).toContain("<context_pack>");
    expect(user).toContain("computeTax(amount: number)");
    expect(user).not.toContain("package-lock.json\n"); // excluded lockfile is not reviewed

    // Raw diff archived under the review's head SHA.
    expect(review.r2DiffKey).toBe(`diffs/staged-one-turn/app/${PR}/${HEAD}.diff`);
    expect(await r2Text(review.r2DiffKey)).toBe(INVOICE_DIFF + LOCK_DIFF);

    // Full redacted trace.
    expect(review.r2TraceKey).toBe(`traces/staged-one-turn/${reviewId}/trace.json`);
    const traceText = await r2Text(review.r2TraceKey);
    expect(traceText).not.toContain("sk-live-0123456789abcdefghijkl");
    expect(traceText).not.toContain(GH_TOKEN);
    const trace = JSON.parse(traceText);
    expect(trace.diagnostics).toMatchObject({
      parts: { total: 1, completed: 1, degraded: 0, failed: 0, hedged: 1 },
      filesReviewed: 1,
      filesSkipped: 0,
      filesExcluded: [{ path: "package-lock.json", reason: "lockfile" }],
      stageLeftOut: [],
      sidePasses: [
        { stage: "system_pass", status: "not_run" },
        { stage: "security_pass", status: "not_run" },
      ],
    });
    expect(trace.parts[0].outcome).toMatchObject({ path: "one_turn", status: "completed" });
    expect(trace.parts[0].outcome.calls[0].deadlineMs).toBeGreaterThan(180_000);
    const critique = JSON.parse(await r2Text(`traces/staged-one-turn/${reviewId}/critique.json`));
    expect(critique.outcome.verifications[0].calls[0].deadlineMs).toBe(90_000);
    expect(findings[0].verifier).toMatchObject({ verdict: "confirmed", reachable: true, introducedByPr: true, actionable: true, decidingLines: ["src/billing/invoice.ts:5"], calls: 1, lookups: 0 });
    expect(trace.parts[0].outcome.calls[0]).toMatchObject({ label: "part-0/logic/turn1", ok: true, hedged: true, attempts: 2 });

    // One ledger row per call: the hedge's losing stream is not billed twice.
    const usage = await ok("query", "usage:byReview", { reviewId }, shard);
    expect(usage.totals).toMatchObject({ calls: 2, inputTokens: 2000 });
    expect(usage.stages.map((s: any) => s.stage)).toEqual(["review_part", "critique"]);

    // Check run opened in_progress and finalized with the verdict.
    const checkCalls = github.calls.filter((c) => c.path.includes("check-runs"));
    expect(checkCalls.map((c) => c.method)).toEqual(["POST", "PATCH"]);
    expect(checkCalls[0]!.body).toMatchObject({ name: "prunae/review", head_sha: HEAD, status: "in_progress", external_id: reviewId });
    expect(checkCalls[1]!.body).toMatchObject({ status: "completed", conclusion: "failure" });
  });

  it("two parts: Turn 1 lookups run in parallel against R2/GitHub, Turn 2 gets submit_review only; side passes run, a timed-out security pass is stage_left_out", async () => {
    const shard = "org:staged-two-turn";
    const { reviewId, llm } = await startReview({
      shard,
      diff: INVOICE_DIFF + ROUTES_DIFF + LOCK_DIFF,
      // Parts deadline at 3.5 s, self-critique until 9 s.
      timeBudgetSeconds: 10,
      // Opted in to thinking on open-ended turns (off by default for DeepSeek).
      runtime: { chunk: twoPartChunk, openEndedThinking: true, budget: { partsShare: 0.35, hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 0.5 } },
      script: (call, signal) => {
        switch (call.kind) {
          case "critique":
            return gradeAll(call);
          case "turn1":
            if (call.part === "api") return submit([], "Decodes paths.");
            return toolCalls([
              { id: "look_1", name: "read_file", args: { path: "src/billing/tax.ts", startLine: 1, endLine: 5 } },
              { id: "look_2", name: "find_usages", args: { symbol: "createInvoice" } },
            ]);
          case "turn2":
            return submit([billingFinding]);
          case "system":
            return submit([
              {
                path: "src/api/routes.ts",
                line: 2,
                severity: "medium",
                category: "api-contract",
                confidence: 0.7,
                title: "Callers already decode paths",
                body: "Double decoding.",
                evidence: "return decodeURIComponent(path);",
              },
            ]);
          case "security":
            return hang(signal); // runs into the parts deadline
          default:
            throw new Error(`unexpected ${call.kind}`);
        }
      },
    });

    const { review, parts, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed", verdict: "request_changes", filesChanged: 3, filesReviewed: 2, filesSkipped: 0 });
    expect(parts.map((p: any) => p.files)).toEqual([["src/api/routes.ts"], ["src/billing/invoice.ts"]]);
    const billing = parts.find((p: any) => p.files[0] === "src/billing/invoice.ts");
    const api = parts.find((p: any) => p.files[0] === "src/api/routes.ts");
    expect(billing).toMatchObject({ status: "completed", hedged: false, degraded: false, lookupCalls: 2, findingsDrafted: 1 });
    expect(api).toMatchObject({ status: "completed", lookupCalls: 0, findingsDrafted: 0 });
    expect(findings.map((f: any) => `${f.path}:${f.line}:${f.status}`).sort()).toEqual([
      "src/api/routes.ts:2:posted",
      "src/billing/invoice.ts:5:posted",
    ]);

    // Turn 2 kept Turn 1's tool list with tool_choice "required" (prefix cache) and carried Turn 1's tool calls plus the deterministic results.
    const [turn2] = llm.of("turn2", "billing");
    expect(llm.of("turn2", "billing")).toHaveLength(1);
    expect(turn2!.tools).toEqual(["read_file", "search_files", "find_usages", "submit_review"]);
    expect(turn2!.toolChoice).toBe("required");
    expect(turn2!.reasoningEffort).toBe("none");
    const assistant = turn2!.messages.find((m) => m.role === "assistant")!;
    expect(assistant.tool_calls).toHaveLength(2);
    const toolMessages = turn2!.messages.filter((m) => m.role === "tool");
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(["look_1", "look_2"]);
    expect(toolMessages[0]!.content).toContain("3 | export function computeTax(amount: number): number {");
    expect(toolMessages[1]!.content).toMatch(/src\/billing\/invoice\.ts:4: \[definition\]/);
    expect(toolMessages[1]!.content).toContain("src/billing/ledger.ts:4:");
    expect(llm.of("turn1", "billing")).toHaveLength(1);
    expect(llm.of("degraded", "billing")).toHaveLength(0);

    // Lookup evidence: the exact ranges read, for Turn 2 and later self-critique.
    const partTrace = JSON.parse(await r2Text(`traces/staged-two-turn/${reviewId}/parts/${billing.partIndex}/trace.json`));
    expect(partTrace.outcome.path).toBe("two_turn");
    expect(partTrace.outcome.lookups).toHaveLength(2);
    expect(partTrace.outcome.lookups[0]).toMatchObject({
      tool: "read_file",
      ok: true,
      files: [{ path: "src/billing/tax.ts", revision: "head", sha: HEAD, startLine: 1, endLine: 5 }],
    });
    expect(partTrace.outcome.lookups[1]).toMatchObject({ tool: "find_usages", ok: true, args: { symbol: "createInvoice" } });
    expect(partTrace.outcome.lookups[1].files.map((f: any) => f.path)).toEqual(
      expect.arrayContaining(["src/billing/invoice.ts", "src/billing/ledger.ts"]),
    );
    // The looked-up files now live in the R2 snapshot cache.
    expect(await env.EMBER_FILES.head(`snapshots/acme/app/${HEAD}/files/${encodeURIComponent("src/billing/tax.ts")}`)).not.toBeNull();

    // Side passes: the whole-PR map went to the system pass; the security pass timed out and was left out.
    const [system] = llm.of("system");
    expect(system!.messages[1]!.content).toContain("<pr_map>");
    expect(system!.messages[1]!.content).toContain("package-lock.json (modified, not reviewed: lockfile)");
    expect(llm.of("security")).toHaveLength(1);
    const trace = JSON.parse(await r2Text(review.r2TraceKey));
    expect(trace.diagnostics.stageLeftOut).toEqual([
      { code: "stage_left_out", stage: "security_pass", reason: expect.stringMatching(/^timeout/) },
    ]);
    expect(trace.diagnostics.sidePasses).toEqual([
      { stage: "system_pass", status: "completed" },
      { stage: "security_pass", status: "left_out", reason: expect.stringMatching(/^timeout/) },
    ]);
    expect(trace.diagnostics.lookups.calls).toBe(2);

    const usage = await ok("query", "usage:byReview", { reviewId }, shard);
    const stages = Object.fromEntries(usage.stages.map((s: any) => [s.stage, s.calls]));
    // One verifier call per finding.
    expect(stages).toEqual({ review_part: 3, system_pass: 1, critique: 2 });
    expect(review.totalInputTokens).toBe(6000);
  });

  it("shares one review slot across three simultaneous passes without starving the chat lane", async () => {
    const shard = "org:parallel-pass-cap";
    let peak = 0;
    let running = 0;
    const { reviewId, llm } = await startReview({
      shard, diff: INVOICE_DIFF, timeBudgetSeconds: 60,
      endpoint: { maxConcurrency: 2, headroomSlots: 1 },
      runtime: { generation: { ...SINGLE_PASS, concernPasses: ["logic", "edges", "state"] } },
      script: async () => {
        peak = Math.max(peak, ++running);
        await new Promise(resolve => setTimeout(resolve, 40));
        running--;
        return submit([]);
      },
    });
    expect((await waitForReview(shard, reviewId)).review.status).toBe("completed");
    expect(llm.calls.filter(c => c.kind === "turn1")).toHaveLength(3);
    expect(peak).toBe(1);
  });

  it("runs every LLM stage as a review-lane item of components.llmPool: lane cap, chat headroom and priority apply", async () => {
    const shard = "org:staged-pool";
    // maxConcurrency 2, one slot of chat headroom: review traffic gets one slot, chat may take the second.
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => (releaseTurn1 = resolve));
    let gated = false;
    let inFlight = 0;
    let reviewInFlight = 0;
    let maxReviewInFlight = 0;
    const order: string[] = [];
    const PROBE = "chat-lane probe";
    const { reviewId, endpointId, llm } = await startReview({
      shard,
      diff: INVOICE_DIFF + ROUTES_DIFF,
      timeBudgetSeconds: 60,
      endpoint: { maxConcurrency: 2, headroomSlots: 1 },
      runtime: { chunk: twoPartChunk, budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 2 } },
      script: async (call) => {
        if (call.kind === "critique") return gradeAll(call);
        if (call.kind === "turn1" && !gated) {
          gated = true;
          await turn1Gate; // holds the review lane's only slot
        }
        return submit([]);
      },
      wrapLlm: (inner) => async (input, init) => {
        const body = JSON.parse(String(init.body));
        const probe = body.messages?.[0]?.content === PROBE;
        order.push(probe ? "chat" : String(classify(body).part ?? classify(body).kind));
        inFlight++;
        if (!probe) maxReviewInFlight = Math.max(maxReviewInFlight, ++reviewInFlight);
        try {
          return probe ? submit([]) : await inner(input, init);
        } finally {
          inFlight--;
          if (!probe) reviewInFlight--;
        }
      },
    });

    // The first part holds the lane's single slot: the pool says so, and its cap is the review lane's.
    const deadline = Date.now() + 10_000;
    while (!gated) {
      if (Date.now() > deadline) throw new Error("no Turn 1 call reached the provider");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const busy = await ok("query", "llm:poolStatus", { endpointId }, shard);
    expect(busy.lanes).toEqual({ chat: 2, review: 1, background: 1 });
    expect(busy.stats).toMatchObject({ running: 1, maxParallelism: 1 });

    // A chat call arriving now gets the headroom slot (the cap opens to 2) at chat priority.
    const chat = await run(
      "llm:schedule",
      { endpointId, stage: "chat", request: { model: MODEL, messages: [{ role: "system", content: PROBE }, { role: "user", content: "hi" }], reasoningMode: "none" } },
      shard,
    );
    expect(chat).toMatchObject({ lane: "chat", priority: 10, poolCap: 2 });
    releaseTurn1();

    const { review, parts } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed" });
    expect(parts.map((p: any) => p.status).sort()).toEqual(["completed", "completed"]);

    // Every stage went through the pool: 2 parts + system pass + security pass (critique had no drafts: still an item).
    const settled = await ok("query", "llm:poolStatus", { endpointId }, shard);
    expect(settled.stats).toMatchObject({ running: 0, pending: 0, maxParallelism: 1 });
    expect(settled.stats.totals.enqueued).toBeGreaterThanOrEqual(6); // 5 review-lane items + the chat call
    expect(settled.stats.finished.success).toBe(settled.stats.totals.enqueued);
    // Review calls never overlapped (one review slot), and the chat call ran before the next review stage did.
    expect(maxReviewInFlight).toBe(1);
    expect(inFlight).toBe(0);
    expect(order.indexOf("chat")).toBe(1);
    expect(llm.calls.filter((c) => c.kind === "turn1")).toHaveLength(2);
  });

  it("Turn 1 timeout degrades exactly once; a part whose degraded call also fails is failed and its files skipped", async () => {
    const shard = "org:staged-degraded";
    const { reviewId, llm } = await startReview({
      shard,
      diff: INVOICE_DIFF + ROUTES_DIFF,
      // Parts deadline at 3.5 s, self-critique until 9 s.
      timeBudgetSeconds: 10,
      runtime: { chunk: twoPartChunk, budget: { partsShare: 0.35, hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 1 } },
      script: (call, signal) => {
        if (call.kind === "critique") return gradeAll(call, { corrected_severity: "medium" });
        if (call.kind === "system" || call.kind === "security") return submit([]);
        if (call.part === "billing") {
          if (call.kind === "turn1") return hang(signal); // runs into its deadline
          if (call.kind === "degraded") return submit([{ ...billingFinding, severity: "major", confidence: "85%" }]);
        }
        if (call.part === "api") {
          if (call.kind === "turn1") return toolCalls([{ name: "read_file", args: { path: "src/api/routes.ts" } }]);
          if (call.kind === "turn2") return toolCalls([{ name: "submit_review", args: "{ this is not json" }]);
          if (call.kind === "degraded") return toolCalls([{ name: "submit_review", args: { verdict: "lgtm" } }]);
        }
        throw new Error(`unexpected ${call.kind}/${call.part}`);
      },
    });

    const { review, parts, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed", verdict: "partial", filesChanged: 2, filesReviewed: 1, filesSkipped: 1 });
    const billing = parts.find((p: any) => p.files[0] === "src/billing/invoice.ts");
    const api = parts.find((p: any) => p.files[0] === "src/api/routes.ts");
    expect(billing).toMatchObject({ status: "degraded", degraded: true, findingsDrafted: 1, lookupCalls: 0 });
    expect(billing.error).toMatch(/^degraded after logic\/turn1_timeout/);
    expect(api).toMatchObject({ status: "failed", degraded: true, findingsDrafted: 0, lookupCalls: 1 });
    expect(api.error).toMatch(/turn2_parse_error/);
    expect(api.error).toMatch(/degraded call unparseable/);

    // Exactly one degraded, non-thinking, submit-only call per part; Turn 1 was never re-run.
    expect(llm.of("turn1", "billing")).toHaveLength(1);
    expect(llm.of("degraded", "billing")).toHaveLength(1);
    expect(llm.of("turn1", "api")).toHaveLength(1);
    expect(llm.of("turn2", "api")).toHaveLength(1);
    expect(llm.of("degraded", "api")).toHaveLength(1);
    for (const degraded of llm.calls.filter((c) => c.kind === "degraded")) {
      expect(degraded.reasoningEffort).toBe("none");
      expect(degraded.tools).toEqual(["submit_review"]);
      expect(degraded.toolChoice).toEqual({ type: "function", function: { name: "submit_review" } });
    }
    // The degraded call carried the lookup results Turn 1 already paid for.
    const [apiDegraded] = llm.of("degraded", "api");
    expect(apiDegraded!.messages[1]!.content).toContain("<lookup_results>");
    expect(apiDegraded!.messages[1]!.content).toContain("2 |   return decodeURIComponent(path);");

    // The degraded finding was normalized (severity synonym, percent confidence) and saved as a draft.
    expect(findings).toHaveLength(1);
    // Confirmed at a corrected (lower) severity: posted, but the review stays partial (a file went unread), never approve.
    expect(findings[0]).toMatchObject({ path: "src/billing/invoice.ts", severity: "medium", confidence: 0.85, status: "posted", critiqueGrade: "proven" });

    const trace = JSON.parse(await r2Text(review.r2TraceKey));
    expect(trace.diagnostics.parts).toMatchObject({ total: 2, degraded: 1, failed: 1 });
    expect(trace.diagnostics.filesSkipped).toBe(1);
    expect(trace.diagnostics.stageLeftOut).toEqual([]);
    const billingTrace = trace.parts.find((p: any) => p.files[0] === "src/billing/invoice.ts");
    expect(billingTrace.outcome.calls.map((c: any) => [c.label, c.ok, c.errorCategory ?? null])).toEqual([
      [`part-${billing.partIndex}/logic/turn1`, false, "timeout"],
      [`part-${billing.partIndex}/degraded`, true, null],
    ]);
  });

  it("an unparseable Turn 1 submission falls back to one degraded call on a single-part PR", async () => {
    const shard = "org:staged-parse";
    const { reviewId, llm } = await startReview({
      shard,
      diff: INVOICE_DIFF,
      timeBudgetSeconds: 60,
      runtime: { budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 2 } },
      script: (call) => {
        if (call.kind === "turn1") return toolCalls([{ name: "submit_review", args: { findings: [{ note: "no path or line" }] } }]);
        if (call.kind === "degraded") return submit([]);
        throw new Error(`unexpected ${call.kind}`);
      },
    });
    const { review, parts, findings } = await waitForReview(shard, reviewId);
    // Nothing found and every file read: approve.
    expect(review).toMatchObject({ status: "completed", verdict: "approve", filesReviewed: 1, filesSkipped: 0, findingsPosted: 0 });
    expect(parts[0]).toMatchObject({ status: "degraded", degraded: true, lookupCalls: 0, findingsDrafted: 0 });
    expect(parts[0].error).toMatch(/turn1_parse_error/);
    expect(findings).toEqual([]);
    expect(llm.calls.map((c) => c.kind)).toEqual(["turn1", "degraded"]);
    const usage = await ok("query", "usage:byReview", { reviewId }, shard);
    expect(Object.fromEntries(usage.stages.map((s: any) => [s.stage, s.calls]))).toEqual({ review_part: 1, review_part_degraded: 1 });
  });

  it("sizes queued stages for the actual fallback before the first request", async () => {
    const shard = "org:staged-start-exhausted";
    const caps: number[] = [];
    const urls: string[] = [];
    const { reviewId } = await startReview({
      shard, diff: INVOICE_DIFF, timeBudgetSeconds: 60, runtime: {}, startExhausted: true,
      script: () => submit([]),
      wrapLlm: inner => async (input, init) => {
        urls.push(String(input));
        caps.push((await ok("query", "llm:poolStatus", {}, shard)).stats.maxParallelism);
        return inner(LLM_HOST + "/chat/completions", init);
      },
    });
    expect((await waitForReview(shard, reviewId)).review.status).toBe("completed");
    expect(caps).toEqual([1]);
    expect(urls).toEqual([LLM_HOST + "/spare/chat/completions"]);
  });

  it("moves to the fallback endpoint when the review endpoint's plan quota is spent, and marks it spent", async () => {
    const shard = "org:staged-quota";
    const urls: string[] = [];
    const { reviewId, endpointId } = await startReview({
      shard,
      diff: INVOICE_DIFF,
      timeBudgetSeconds: 60,
      runtime: { budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 2 } },
      fallback: true,
      script: (call) => {
        if (call.kind === "critique") return gradeAll(call);
        if (call.kind === "turn1") return submit([billingFinding]);
        throw new Error(`unexpected ${call.kind}`);
      },
      wrapLlm: (inner) => async (input, init) => {
        urls.push(String(input));
        if (String(input).startsWith(`${LLM_HOST}/spare/`)) return inner(`${LLM_HOST}/chat/completions`, init);
        return new Response(JSON.stringify({ error: { type: "insufficient_quota", message: "5-hour usage limit reached" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const { review } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed", findingsPosted: 1 });
    // The spent endpoint was tried first; once a call reached the fallback, nothing went back to the spent one.
    const onSpare = (u: string) => u.startsWith(`${LLM_HOST}/spare/`);
    expect(onSpare(urls[0]!)).toBe(false);
    const firstSpare = urls.findIndex(onSpare);
    expect(firstSpare).toBeGreaterThan(0);
    expect(urls.slice(firstSpare).every(onSpare)).toBe(true);
    expect(urls.filter(onSpare).length).toBeGreaterThanOrEqual(2);
    expect((await ok("query", "endpoints:get", { endpointId }, shard)).exhaustedUntil).toBeGreaterThan(Date.now());
  });

  it("fails the review with a setup error when no LLM endpoint is configured", async () => {
    const shard = "org:staged-unconfigured";
    const repoId = await ok(
      "mutation",
      "repos:upsert",
      { githubRepoId: 1, owner: "acme", name: "app", defaultBranch: "main", enabled: true, autoReview: true },
      shard,
    );
    const { reviewId } = await ok(
      "mutation",
      "reviews:enqueue",
      { repoId, prNumber: PR, prTitle: "x", prAuthor: "octo", baseSha: BASE_SHA, headSha: HEAD, trigger: "manual" },
      shard,
    );
    const { review, parts } = await waitForReview(shard, reviewId);
    expect(review.status).toBe("failed");
    expect(review.error).toMatch(/^no_llm_endpoint: /);
    expect(parts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("review building blocks", () => {
  it("reserves space for one suggested fix within the finding body limit", () => {
    const finding = { path: "src/a.ts", line: 1, title: "Duplicate write", fix: "Guard the write." };
    const existing = "Retries repeat the change.\n\n**Suggested  fix** Use a stable key.";
    const repeated = "Guard  the\nwrite.";
    const result = parseSubmitReview({
      findings: ["x".repeat(8_100), existing, repeated].map(body => ({ ...finding, body })),
    }, { source: "review_part" });
    if (!result.ok) throw new Error("Expected a valid submission");
    expect(result.findings[0]?.body).toHaveLength(8_000);
    expect(result.findings[0]?.body.endsWith("\n\n**Suggested fix** Guard the write.")).toBe(true);
    expect(result.findings[1]?.body).toBe(existing);
    expect(result.findings[2]?.body).toBe(repeated);
  });

  it("parses submit_review leniently but rejects unusable output", () => {
    const allowed = new Set(["src/a.ts"]);
    const parsed = parseSubmitReview(
      '```json\n{"findings":[{"path":"b/src/a.ts","line":"12","endLine":11,"severity":"Blocker","category":"Security","confidence":"high","title":"x","body":"y","fix":"Guard the write.","evidence":["l1","l2"]},{"path":"other.ts","line":1,"title":"t","body":"b"}],"summary":"s",}\n```',
      { source: "review_part", partIndex: 3, allowedPaths: allowed },
    );
    expect(parsed).toMatchObject({
      ok: true,
      summary: "s",
      findings: [
        { path: "src/a.ts", line: 12, severity: "critical", category: "security", confidence: 0.85, body: "y\n\n**Suggested fix** Guard the write.", evidence: "l1\nl2", partIndex: 3, source: "review_part" },
      ],
    });
    expect(parsed.ok && parsed.findings[0]).not.toHaveProperty("endLine");
    expect(parsed.ok && parsed.warnings.some((w) => w.includes("other.ts"))).toBe(true);

    expect(parseSubmitReview("{ nope", { source: "review_part" })).toMatchObject({ ok: false });
    expect(parseSubmitReview({ verdict: "lgtm" }, { source: "review_part" })).toMatchObject({ ok: false });
    expect(parseSubmitReview({ findings: [{ title: "no anchor" }] }, { source: "review_part" })).toMatchObject({ ok: false });
    expect(parseSubmitReview({ findings: [] }, { source: "system_pass" })).toEqual({ ok: true, findings: [], warnings: [] });
  });

  it("keeps active turns alive past three minutes and reserves a single bounded fallback", () => {
    const plan = planReviewBudget(0, resolveBudgetSettings());
    expect(plan).toMatchObject({ partsDeadlineAt: 270_000, critiqueDeadlineAt: 300_000, hardDeadlineAt: 300_000 });
    let now = 0;
    const budget = BudgetTracker.forStage(plan, () => now);
    expect(budget.thinkingTurnMs()).toBe(240_000);
    expect(budget.degradedCallMs()).toBe(120_000);
    now = 200_000;
    expect(budget.thinkingTurnMs()).toBe(40_000);
    expect(budget.degradedCallMs()).toBe(70_000); // only unused part time
    now = 255_000;
    expect(budget.thinkingTurnMs()).toBeNull();
    expect(budget.degradedCallMs()).toBe(30_000);
    now = 295_000;
    expect(budget.degradedCallMs()).toBe(5_000); // the deadline takes priority over the reserve
    now = 299_500;
    expect(budget.degradedCallMs()).toBeNull();
  });

  it("honors a fallback reserve above two minutes without crossing the critique deadline", () => {
    const plan = planReviewBudget(0, resolveBudgetSettings({ degradedCallSeconds: 150, critiqueShare: 0.95 }));
    let now = 0;
    const budget = BudgetTracker.forStage(plan, () => now);
    expect(budget.thinkingTurnMs()).toBe(120_000);
    expect(budget.degradedCallMs()).toBe(150_000);
    now = 130_000;
    expect(budget.degradedCallMs()).toBe(150_000); // only 140s of part time remain
    now = 275_000;
    expect(budget.degradedCallMs()).toBe(10_000);
    now = 285_000;
    expect(budget.degradedCallMs()).toBeNull();
  });

  it("gives a critique with many drafts up to twice its share, inside the review's cutoff", () => {
    const plan = planReviewBudget(0, resolveBudgetSettings());
    const remaining = (now: number, needMs: number) => BudgetTracker.forStage(plan, () => now, needMs).critiqueRemainingMs();
    expect(remaining(0, verificationNeedMs(12, 10))).toBe(300_000);
    expect(remaining(0, verificationNeedMs(50, 10))).toBe(375_000);
    expect(remaining(0, verificationNeedMs(400, 10))).toBe(600_000);
    expect(remaining(500_000, verificationNeedMs(400, 10))).toBe(400_000); // 900 s after creation at the latest
    expect(remaining(600_000, verificationNeedMs(400, 10))).toBe(300_000);
  });

  it("lets queued parts and critique start after a delay without extending the global cutoff on retries", () => {
    const plan = planReviewBudget(0, resolveBudgetSettings());
    let now = 360_000;
    const part = BudgetTracker.forStage(plan, () => now);
    expect(part.plan).toEqual(planReviewBudget(now, resolveBudgetSettings()));
    expect(part.thinkingTurnMs()).toBe(240_000);
    expect(part.sidePassMs()).toBe(240_000); // keeps the fast pass reserve, like a thinking turn
    now += 120_000;
    expect(part.thinkingTurnMs()).toBe(120_000);
    expect(BudgetTracker.forStage(plan, () => now).critiqueRemainingMs()).toBe(300_000);
    now = 900_001;
    const late = BudgetTracker.forStage(plan, () => now);
    expect(late.thinkingTurnMs()).toBeNull();
    expect(late.sidePassMs()).toBeNull();
    expect(late.degradedCallMs()).toBeNull();
    expect(late.critiqueRemainingMs()).toBeLessThan(0);
    expect(plan.startedAt).toBe(0);
  });

  it("bounds individual calls even with a longer repository budget", () => {
    const plan = planReviewBudget(0, resolveBudgetSettings({ timeBudgetSeconds: 900 }));
    const budget = BudgetTracker.forStage(plan, () => 0);
    expect(budget.thinkingTurnMs()).toBe(300_000);
    expect(budget.sidePassMs()).toBe(300_000);
    expect(budget.degradedCallMs()).toBe(120_000);
  });
});
