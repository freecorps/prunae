import { manifest } from "./manifest.ts";
import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { GitHubClient } from "../src/github/client.ts";
import { RECHECK_SYSTEM_PROMPT, VERIFY_SYSTEM_PROMPT, hunkExcerpt, RECHECK_MAX_RANGE_LINES, replacementInRange, replacementLine } from "../src/review/critique.ts";
import { matchCommentIds, planPublication } from "../src/review/publish.ts";
import { PART_SYSTEM_PROMPT, SECURITY_PASS_PROMPT, SYSTEM_PASS_PROMPT } from "../src/review/prompts.ts";
import { setReviewRuntime, type ReviewRuntime } from "../src/review/runtime.ts";
import { parseUnifiedDiff, type Severity } from "@freecorps/prunae-core";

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
const GH_TOKEN = "ghs_critiquepublishtoken0123456789";
const LEAKED = "ghp_LEAKEDTOKEN0123456789abcdefghijKLMN";
const HEAD = "b1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const BASE_SHA = "1f1e2d3c4b5a69788796a5b4c3d2e1f001234567";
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

/** Polls until the review ends, recording every status it was seen in. */
async function waitForReview(shard: string, reviewId: string, timeoutMs = 18_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  const seen: string[] = [];
  for (;;) {
    const value = await ok("query", "reviews:get", { reviewId }, shard);
    if (seen[seen.length - 1] !== value.review.status) seen.push(value.review.status);
    if (["completed", "failed", "canceled"].includes(value.review.status)) return { ...value, seen };
    if (Date.now() > deadline) throw new Error(`review did not finish: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function r2Json(key: string): Promise<any> {
  const object = await env.EMBER_FILES.get(key);
  expect(object, `R2 object ${key}`).not.toBeNull();
  return object!.json();
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------------------
// Repository and PR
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
  "src/billing/log.ts": "export function log(message: string) {\n  console.log(message);\n}\n",
  "src/api/routes.ts": "export function route(path: string) {\n  return decodeURIComponent(path);\n}\n",
  "package-lock.json": '{ "lockfileVersion": 3 }\n',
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
  body: any;
}

interface FakeGitHubOptions {
  truncatedTree?: boolean;
  /** Reject a review that carries inline comments with HTTP 422. */
  rejectInline?: boolean;
  /** Delay the review submission (to observe the `publishing` status). */
  reviewDelayMs?: number;
  /** PR base revision (default `BASE_SHA`) and the files it holds (the policy files: `.prunae.yaml`). */
  baseSha?: string;
  baseFiles?: Record<string, string>;
}

function fakeGitHub(diff: string, options: FakeGitHubOptions = {}) {
  // The snapshot cache keys trees by repository and immutable revision across tests.
  const headSha = options.truncatedTree ? "d".repeat(40) : HEAD;
  const calls: GitHubCall[] = [];
  let reviewComments: { path: string; body: string }[] = [];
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
        head: { ref: "feat/tax", sha: headSha, repo: { full_name: "acme/app" } },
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
      const text = ref === headSha ? HEAD_FILES[file] : ref === options.baseSha ? options.baseFiles?.[file] : undefined;
      if (text === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", path: file, sha: `blob-${file}`, size: text.length, encoding: "base64", content: utf8Base64(text) });
    }
    if (options.baseSha && path.startsWith(`/git/trees/${options.baseSha}`)) {
      const files = { ...HEAD_FILES, ...options.baseFiles };
      return json({
        sha: options.baseSha,
        truncated: false,
        tree: Object.entries(files).map(([p, text]) => ({ path: p, mode: "100644", type: "blob", sha: `blob-${p}`, size: text.length })),
      });
    }
    if (path.startsWith("/git/trees/")) {
      return json({
        sha: headSha,
        truncated: options.truncatedTree ?? false,
        tree: Object.entries(HEAD_FILES).map(([p, text]) => ({ path: p, mode: "100644", type: "blob", sha: `blob-${p}`, size: text.length })),
      });
    }
    if (path === `/pulls/${PR}/reviews` && method === "POST") {
      if (options.reviewDelayMs) await delay(options.reviewDelayMs);
      const submitted = body as { event: string; body: string; comments?: { path: string; body: string }[] };
      if (options.rejectInline && (submitted.comments?.length ?? 0) > 0) {
        return json({ message: "Unprocessable Entity", errors: ["Line could not be resolved"] }, 422);
      }
      reviewComments = submitted.comments ?? [];
      return json({
        id: 777,
        node_id: "PRR_1",
        state: "COMMENTED",
        body: submitted.body,
        commit_id: headSha,
        html_url: `https://github.com/acme/app/pull/${PR}#pullrequestreview-777`,
        submitted_at: "2026-12-02T00:00:00Z",
      });
    }
    if (path === `/pulls/${PR}/reviews/777/comments`) {
      return json(
        reviewComments.map((c, i) => ({
          id: 5001 + i,
          node_id: `PRRC_${i}`,
          body: c.body,
          path: c.path,
          in_reply_to_id: null,
          user: { login: "prunae[bot]", type: "Bot" },
          html_url: `https://github.com/acme/app/pull/${PR}#discussion_r${5001 + i}`,
          created_at: "2026-12-02T00:00:00Z",
        })),
      );
    }
    if (path === "/check-runs" && method === "POST") {
      return json({ id: 9001, name: "prunae/review", head_sha: headSha, status: "in_progress", conclusion: null, html_url: null, details_url: null }, 201);
    }
    if (path === "/check-runs/9001" && method === "PATCH") {
      return json({ id: 9001, name: "prunae/review", head_sha: headSha, status: "completed", conclusion: "neutral", html_url: null, details_url: null });
    }
    return json({ message: `unexpected ${method} ${url.pathname}` }, 404);
  };
  const reviews = () => calls.filter((c) => c.method === "POST" && c.path === `/repos/acme/app/pulls/${PR}/reviews`);
  const checkRuns = () => calls.filter((c) => c.path.includes("check-runs"));
  return { calls, fetch, reviews, checkRuns, headSha };
}

// ---------------------------------------------------------------------------------------------------------------
// Scripted LLM
// ---------------------------------------------------------------------------------------------------------------

const USAGE = {
  prompt_tokens: 1000,
  completion_tokens: 200,
  prompt_tokens_details: { cached_tokens: 400 },
  completion_tokens_details: { reasoning_tokens: 50 },
};

type CallKind = "turn1" | "turn2" | "system" | "security" | "critique";

interface LlmCall {
  kind: CallKind;
  part: "billing" | "api" | null;
  user: string;
  messages: { role: string; content: string | null }[];
  tools: string[];
  reasoningEffort: unknown;
}

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolCalls(calls: { id?: string; name: string; args: unknown }[]): Response {
  return sse([
    {
      id: "c1",
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: calls.map((c, i) => ({
              index: i,
              id: c.id ?? `call_${i}`,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
    },
    { id: "c1", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: USAGE },
  ]);
}

const submit = (findings: unknown[], summary = "ok") => toolCalls([{ name: "submit_review", args: { findings, summary } }]);

function hang(signal: AbortSignal | null | undefined): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
  });
}

/** The title of the claim one verification call is about. */
function claimTitle(user: string): string {
  return /<claim>[\s\S]*?\nTitle: (.*)\n/.exec(user)?.[1] ?? "";
}

type Verdict = "confirmed" | "refuted" | "undetermined" | "likely" | "pre_existing";

function verdictArgs(verdict: Verdict, extra: Record<string, unknown> = {}) {
  const all = verdict !== "refuted";
  return {
    verdict: verdict === "likely" ? "undetermined" : verdict === "pre_existing" ? "confirmed" : verdict,
    reachable: all,
    introduced_by_pr: verdict !== "pre_existing" && all,
    actionable: all && verdict !== "undetermined",
    deciding_lines: ["src/billing/invoice.ts:5"],
    reason: "decided by the quoted line",
    ...extra,
  };
}

/** A verifier answer for the claim of this call, chosen by its title. */
function grades(user: string, verdictOf: (title: string) => Verdict): Response {
  return toolCalls([{ name: "submit_verdict", args: verdictArgs(verdictOf(claimTitle(user))) }]);
}

type Script = (call: LlmCall, signal: AbortSignal | null | undefined) => Response | Promise<Response>;

function fakeLlm(script: Script) {
  const calls: LlmCall[] = [];
  const fetch: FetchLike = async (_input, init) => {
    const body = JSON.parse(String(init.body));
    const messages = body.messages as { role: string; content: string | null }[];
    const system = messages[0]?.content ?? "";
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    const kind: CallKind =
      system === PART_SYSTEM_PROMPT
        ? messages.some((m) => m.role === "tool")
          ? "turn2"
          : "turn1"
        : system === SYSTEM_PASS_PROMPT
          ? "system"
          : system === SECURITY_PASS_PROMPT
            ? "security"
            : system === VERIFY_SYSTEM_PROMPT || system === RECHECK_SYSTEM_PROMPT
              ? "critique"
              : (() => {
                  throw new Error(`unexpected prompt: ${system.slice(0, 60)}`);
                })();
    const part = kind === "turn1" || kind === "turn2" ? (user.includes("- src/billing/invoice.ts") ? "billing" : "api") : null;
    const call: LlmCall = {
      kind,
      part,
      user,
      messages,
      tools: ((body.tools ?? []) as { function: { name: string } }[]).map((t) => t.function.name),
      reasoningEffort: body.reasoning_effort,
    };
    calls.push(call);
    return script(call, init.signal);
  };
  return { calls, fetch, of: (kind: CallKind) => calls.filter((c) => c.kind === kind) };
}

async function startReview(shard: string, diff: string, timeBudgetSeconds: number, runtime: Partial<ReviewRuntime>, script: Script, gh: FakeGitHubOptions = {}) {
  const github = fakeGitHub(diff, gh);
  const llm = fakeLlm(script);
  setReviewRuntime({
    generation: SINGLE_PASS,
    github: () => new GitHubClient({ auth: { token: GH_TOKEN }, fetch: github.fetch, sleep: async () => undefined }),
    llmFetch: llm.fetch,
    ...runtime,
  });
  const repoId = await ok(
    "mutation",
    "repos:upsert",
    { githubRepoId: 4343, owner: "acme", name: "app", defaultBranch: "main", enabled: true, autoReview: true },
    shard,
  );
  const endpointId = await ok(
    "mutation",
    "endpoints:create",
    { name: "review-llm", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 8 },
    shard,
  );
  await run("reviews:configurePipeline", { repoId, endpointId, reviewModel: MODEL, timeBudgetSeconds }, shard);
  const { reviewId } = await ok(
    "mutation",
    "reviews:enqueue",
    { repoId, prNumber: PR, prTitle: "Add tax", prAuthor: "octo", baseSha: gh.baseSha ?? BASE_SHA, headSha: github.headSha, trigger: "manual" },
    shard,
  );
  return { reviewId: reviewId as string, github, llm };
}

// ---------------------------------------------------------------------------------------------------------------
// Draft findings
// ---------------------------------------------------------------------------------------------------------------

const F = {
  high: {
    path: "src/billing/invoice.ts",
    line: 5,
    severity: "high",
    category: "correctness",
    confidence: 0.9,
    title: "Tax is added to totals without rounding",
    body: "computeTax returns amount * 0.2 unrounded, so totals carry fractional cents.",
    suggestion: "  const total = Math.round((amount + computeTax(amount)) * 100) / 100;",
    evidence: "const total = amount + computeTax(amount);",
    quote: "  const total = amount + computeTax(amount);",
  },
  unusedImport: {
    path: "src/billing/invoice.ts",
    line: 2,
    severity: "low",
    category: "maintainability",
    confidence: 0.7,
    title: "Unused import of computeTax",
    body: "computeTax is imported but never used.",
    evidence: 'import { computeTax } from "./tax";',
    quote: 'import { computeTax } from "./tax";',
  },
  logIgnored: {
    path: "src/billing/invoice.ts",
    line: 6,
    severity: "medium",
    category: "reliability",
    confidence: 0.9,
    title: "Result of `log()` is ignored",
    body: "The returned status is dropped.",
    evidence: "return { id, total };",
    quote: "  return { id, total };",
  },
  outside: {
    path: "src/billing/invoice.ts",
    line: 50,
    severity: "medium",
    category: "correctness",
    confidence: 0.95,
    title: "Stale rate cached across invoices",
    body: `The cached rate is never refreshed; the deploy key ${LEAKED} is also logged next to it.`,
    evidence: "RATE",
  },
  decodeIgnored: {
    path: "src/api/routes.ts",
    line: 2,
    severity: "medium",
    category: "reliability",
    confidence: 0.8,
    title: "Result of `decodeURIComponent()` is ignored",
    body: "Same pattern as in invoice.ts.",
    evidence: "return decodeURIComponent(path);",
    quote: "  return decodeURIComponent(path);",
  },
  unverified: {
    path: "src/api/routes.ts",
    line: 1,
    severity: "medium",
    category: "correctness",
    confidence: 0.6,
    title: "Route may be called with undefined",
    body: "Callers might pass undefined.",
    evidence: "export function route(path: string) {",
    quote: "export function route(path: string) {",
  },
  duplicate: {
    path: "src/billing/invoice.ts",
    line: 5,
    severity: "medium",
    category: "correctness",
    confidence: 0.8,
    title: "Totals include unrounded tax",
    body: "Totals are not rounded to cents.",
    evidence: "const total = amount + computeTax(amount);",
    quote: "  const total = amount + computeTax(amount);",
  },
  security: {
    path: "src/api/routes.ts",
    line: 2,
    severity: "medium",
    category: "security",
    confidence: 0.7,
    title: "Decoded path reaches the file system unchecked",
    body: "An encoded ../ survives decoding and is used as a path.",
    evidence: "return decodeURIComponent(path);",
    quote: "  return decodeURIComponent(path);",
  },
};

afterEach(() => {
  setReviewRuntime(null);
});

// ---------------------------------------------------------------------------------------------------------------

describe("critique → publish workflow", () => {
  it("rejects conflicting verdicts in one answer, retries once, and lists the serious draft for a human", async () => {
    const shard = "org:critique-split";
    const { reviewId, github, llm } = await startReview(shard, INVOICE_DIFF, 60, {}, call => {
      if (call.kind === "turn1") return submit([F.high, F.logIgnored]);
      if (claimTitle(call.user) === F.high.title) {
        return toolCalls([
          { name: "submit_verdict", args: verdictArgs("confirmed") },
          { name: "submit_verdict", args: verdictArgs("refuted") },
        ]);
      }
      return grades(call.user, () => "confirmed");
    });
    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ verdict: "partial", findingsPosted: 1 });
    const byTitle = (title: string) => findings.find((f: any) => f.title === title);
    expect(byTitle(F.logIgnored.title).status).toBe("posted");
    expect(byTitle(F.high.title)).toMatchObject({ status: "dismissed", critiqueGrade: "unverified", verifier: { verdict: "undetermined", failed: true, retried: true } });
    // Investigation turn + one non-thinking retry for the disputed draft; one call for the other. Two well-formed
    // calls that disagree are a parse error, not unreadable text, so no repair call runs before the retry.
    expect(llm.of("critique")).toHaveLength(3);
    const disputed = llm.of("critique").filter((c) => claimTitle(c.user) === F.high.title);
    expect(disputed).toHaveLength(2);
    expect(disputed[0]!.tools).toContain("submit_verdict");
    expect(disputed[1]!.reasoningEffort).toBe("none");
    const body = github.reviews()[0]!.body.body as string;
    expect(body).toContain("### Needs a human look");
    expect(body).toContain(F.high.title);
    expect(body).toContain("verifier: 1 item(s) without a verdict (1 parse error); never posted inline");
  });

  describe("a stage whose invocation dies", () => {
    const confirmed = (call: LlmCall) => (call.kind === "turn1" ? submit([F.high]) : grades(call.user, () => "confirmed"));
    /** The queue here runs one batch at a time, so a silent attempt has to end for the next stage to start. */
    const late = (ms: number, answer: () => Response) => new Promise<Response>((resolve) => setTimeout(() => resolve(answer()), ms));

    it("runs again and the review completes; the late answer of the first attempt is ignored", async () => {
      let critiques = 0;
      const { reviewId, github } = await startReview("org:critique-dead", INVOICE_DIFF, 60, { stageWatch: { beatMs: 60_000, silentMs: 2_000 } }, (call) => {
        if (call.kind !== "critique" || ++critiques > 1) return confirmed(call);
        return late(3_000, () => grades(call.user, () => "refuted"));
      });
      const { review, findings } = await waitForReview("org:critique-dead", reviewId);
      expect(critiques).toBe(2);
      expect(review).toMatchObject({ status: "completed", verdict: "request_changes", findingsPosted: 1 });
      expect(github.reviews()).toHaveLength(1);
      expect(findings[0]).toMatchObject({ status: "posted" });
    });

    it("ends the review as partial soon after a second silence, not at the end of the workflow's wait", async () => {
      const { reviewId } = await startReview("org:critique-dead-twice", INVOICE_DIFF, 60, { stageWatch: { beatMs: 60_000, silentMs: 1_000 } }, (call) =>
        call.kind === "critique" ? late(4_000, () => grades(call.user, () => "confirmed")) : confirmed(call));
      const { review, findings } = await waitForReview("org:critique-dead-twice", reviewId);
      expect(review).toMatchObject({ status: "completed", verdict: "partial" });
      expect(findings[0]).toMatchObject({ status: "draft" });
    });

    it("leaves a slow stage that reports alone", async () => {
      let critiques = 0;
      const { reviewId } = await startReview("org:critique-slow", INVOICE_DIFF, 60, { stageWatch: { beatMs: 200, silentMs: 1_000 } }, async (call) => {
        if (call.kind === "critique") {
          critiques++;
          await new Promise((resolve) => setTimeout(resolve, 3_000));
        }
        return confirmed(call);
      });
      const { review } = await waitForReview("org:critique-slow", reviewId);
      expect(critiques).toBe(1);
      expect(review).toMatchObject({ status: "completed", findingsPosted: 1 });
    });
  });

  it("prepare → reviewing → critiquing → publishing → completed: grades, drops, dedupes, groups, caps and posts", async () => {
    const shard = "org:critique-publish";
    const { reviewId, github, llm } = await startReview(
      shard,
      INVOICE_DIFF + ROUTES_DIFF + LOCK_DIFF,
      60,
      {
        chunk: { maxPartTokens: 150 },
        budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 1 },
        maxInlineComments: 2,
      },
      async (call) => {
        switch (call.kind) {
          case "turn1":
            await delay(150); // long enough to observe `reviewing`
            if (call.part === "api") return submit([F.decodeIgnored, F.unverified], "Decodes request paths.");
            return toolCalls([{ id: "look_1", name: "read_file", args: { path: "src/billing/tax.ts", startLine: 1, endLine: 5 } }]);
          case "turn2":
            return submit([F.high, F.unusedImport, F.logIgnored, F.outside], "Adds tax to invoices.");
          case "system":
            return submit([F.duplicate], "Adds tax to invoice totals and decodes route paths.");
          case "security":
            return submit([F.security]);
          case "critique":
            await delay(300); // long enough to observe `critiquing`
            return grades(call.user, (title) => (title.startsWith("Unused import") ? "refuted" : title.startsWith("Route may") ? "undetermined" : "confirmed"));
        }
      },
      { reviewDelayMs: 300 },
    );

    const { review, findings, seen } = await waitForReview(shard, reviewId);
    // Every stage was visible, in order.
    const order = ["reviewing", "critiquing", "publishing", "completed"];
    expect(seen.filter((s: string) => order.includes(s))).toEqual(order);

    expect(review).toMatchObject({
      status: "completed",
      verdict: "request_changes",
      githubReviewId: 777,
      githubCheckRunId: 9001,
      findingsPosted: 5,
      filesChanged: 3,
      filesReviewed: 2,
      filesSkipped: 0,
    });
    expect(review).not.toHaveProperty("error");

    const byTitle = (title: string) => findings.find((f: any) => f.title === title);
    // Verification: refuted and undetermined drafts dropped (a medium undetermined draft is not listed for a human).
    expect(byTitle(F.unusedImport.title)).toMatchObject({ status: "dismissed", critiqueGrade: "dismissed" });
    // Speculation with no concrete failure never reaches the critic: the hedging gate drops it first.
    expect(byTitle(F.unverified.title)).toMatchObject({ status: "dismissed", gateOutcome: "hedging" });
    expect(byTitle(F.unusedImport.title)).not.toHaveProperty("githubCommentId");
    // Dedupe: the whole-PR pass repeated the part's finding; it folds into the stronger one.
    expect(byTitle(F.duplicate.title)).toMatchObject({ status: "dismissed", critiqueGrade: "proven", groupKey: byTitle(F.high.title).groupKey });
    // Posted: inline comments carry their GitHub comment ids; the grouped repeat shares its primary's comment.
    expect(byTitle(F.high.title)).toMatchObject({ status: "posted", publication: "inline", critiqueGrade: "proven", githubCommentId: 5001 });
    expect(byTitle(F.logIgnored.title)).toMatchObject({ status: "posted", githubCommentId: 5002, groupKey: "reliability:result-of-is-ignored" });
    expect(byTitle(F.decodeIgnored.title)).toMatchObject({ status: "posted", githubCommentId: 5002, groupKey: "reliability:result-of-is-ignored" });
    // Over the cap / outside the diff: posted in the summary, no inline comment.
    expect(byTitle(F.security.title)).toMatchObject({ status: "posted", critiqueGrade: "proven" });
    expect(byTitle(F.security.title)).not.toHaveProperty("githubCommentId");
    expect(byTitle(F.outside.title)).toMatchObject({ status: "posted" });
    expect(byTitle(F.outside.title)).not.toHaveProperty("githubCommentId");

    // GitHub review: one submission, REQUEST_CHANGES at the reviewed head, two inline comments.
    const [submitted, ...more] = github.reviews();
    expect(more).toEqual([]);
    expect(submitted!.body).toMatchObject({ event: "REQUEST_CHANGES", commit_id: HEAD });
    const comments = submitted!.body.comments as { path: string; line: number; side: string; body: string }[];
    expect(comments.map((c) => `${c.path}:${c.line}:${c.side}`)).toEqual(["src/billing/invoice.ts:5:RIGHT", "src/billing/invoice.ts:6:RIGHT"]);
    expect(comments[0]!.body).toContain("<sub>High · correctness · verified</sub>");
    expect(comments[0]!.body).toContain("```suggestion\n  const total = Math.round((amount + computeTax(amount)) * 100) / 100;\n```");
    expect(comments[1]!.body).toContain("Also at: `src/api/routes.ts:2`");
    const body = submitted!.body.body as string;
    expect(body).toContain("## Prunae review: Changes requested");
    expect(body).toContain("**Coverage:** 2/3 files reviewed · 1 excluded by filters");
    expect(body).toContain("**Findings:** 5 (1 high, 4 medium), 2 as inline comments");
    expect(body).toContain("Adds tax to invoice totals and decodes route paths."); // walkthrough from the whole-PR pass
    expect(body).toContain("### Outside the diff\n\n- **🟠 Medium** `src/billing/invoice.ts:50` — Stale rate cached across invoices");
    expect(body).toContain("### More findings\n\n- **🟠 Medium** `src/api/routes.ts:2` — Decoded path reaches the file system unchecked");
    expect(body).toContain("1 duplicate draft(s) merged");
    // Secrets never reach GitHub.
    expect(JSON.stringify(github.calls.map((c) => c.body))).not.toContain(LEAKED);
    expect(body).toContain("[REDACTED]");

    // Check run finalized with the verdict, coverage summary and annotations.
    const checks = github.checkRuns();
    expect(checks.map((c) => c.method)).toEqual(["POST", "PATCH"]);
    expect(checks[1]!.body).toMatchObject({
      status: "completed",
      conclusion: "failure",
      output: { title: "Changes requested · 5 findings (1 high, 4 medium)" },
    });
    expect(checks[1]!.body.output.summary).toBe(body);
    const annotations = checks[1]!.body.output.annotations as any[];
    expect(annotations.map((a) => `${a.path}:${a.start_line}:${a.annotation_level}`)).toEqual([
      "src/billing/invoice.ts:5:failure",
      "src/billing/invoice.ts:6:warning",
      "src/api/routes.ts:2:warning",
      "src/billing/invoice.ts:50:warning",
    ]);

    // One fresh verification per distinct draft (the whole-PR pass's near-duplicate inherits its keeper's verdict). The
    // verifier saw the claim, the hunk, the head-side excerpt and the part's context, never the reviewer's conversation.
    const critiqueCalls = llm.of("critique");
    expect(critiqueCalls).toHaveLength(6); // 8 drafts: the hedging gate drops one, the duplicate inherits its keeper's verdict
    const billing = critiqueCalls.find((c) => claimTitle(c.user) === F.high.title)!;
    expect(billing.tools).toEqual(["read_file", "search_files", "find_usages", "submit_verdict"]);
    expect(billing.user).not.toContain("<lookup_results");
    expect(billing.user).toContain("  5 +  const total = amount + computeTax(amount);");
    expect(billing.user).toContain('<head_excerpt path="src/billing/invoice.ts">');
    expect(billing.user).toContain("export function computeTax(amount: number): number {");
    expect(billing.user).toContain("Reviewer's evidence:\nconst total = amount + computeTax(amount);");
    expect(billing.user).toContain("<enclosing_symbol>\nfunction createInvoice");
    expect(critiqueCalls.some((c) => claimTitle(c.user) === F.duplicate.title)).toBe(false);
    const usage = await ok("query", "usage:byReview", { reviewId }, shard);
    expect(Object.fromEntries(usage.stages.map((s: any) => [s.stage, s.calls]))).toMatchObject({ critique: 6 });

    // Traces: verification decisions and the publication, redacted.
    const critiqueTrace = await r2Json(`traces/critique-publish/${reviewId}/critique.json`);
    expect(critiqueTrace.decisions).toHaveLength(7);
    expect(critiqueTrace.decisions.find((d: any) => d.findingId === byTitle(F.duplicate.title)._id)).toMatchObject({ duplicateOf: byTitle(F.high.title)._id });
    expect(critiqueTrace.outcome.verifications.map((b: any) => b.status)).toEqual(Array(6).fill("verified"));
    const publishTrace = await r2Json(`traces/critique-publish/${reviewId}/publish.json`);
    expect(publishTrace).toMatchObject({ event: "REQUEST_CHANGES", githubReviewId: 777, counts: { inline: 2, overflow: 1, unanchored: 1, posted: 5 } });
    expect(JSON.stringify(publishTrace)).not.toContain(LEAKED);
  });

  it("posts likely defects capped at medium only under verify.inline: confirmed_and_likely", async () => {
    const shard = "org:likely-severity";
    await ok("mutation", "profiles:setOrgDefaults", { values: { "verify.inline": "confirmed_and_likely" } }, shard);
    const { reviewId, github } = await startReview(shard, INVOICE_DIFF, 60, { budget: { minThinkingSeconds: 0.1, degradedCallSeconds: 1 } }, call => {
      if (call.kind === "turn1") return submit([F.high, { ...F.logIgnored, severity: "critical", confidence: 0.99 }]);
      if (call.kind === "critique") return grades(call.user, () => "likely");
      throw new Error(`unexpected ${call.kind}`);
    });
    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ verdict: "comment", findingsPosted: 2 });
    for (const finding of findings) {
      expect(finding).toMatchObject({ status: "posted", critiqueGrade: "likely", severity: "medium" });
    }
    expect(github.reviews()[0]!.body.event).toBe("COMMENT");
  });

  it("never posts undetermined drafts by default: serious ones need a human look, pre-existing ones are listed", async () => {
    const shard = "org:verify-default";
    const preexisting = { ...F.logIgnored, severity: "high", title: "Invoice id is never validated", body: "createInvoice accepts any id." };
    let highTurns = 0;
    const { reviewId, github, llm } = await startReview(shard, INVOICE_DIFF, 60, { budget: { minThinkingSeconds: 0.1, degradedCallSeconds: 1 } }, call => {
      if (call.kind === "turn1") return submit([F.high, preexisting, F.unusedImport]);
      if (call.kind !== "critique") throw new Error(`unexpected ${call.kind}`);
      // The verifier investigates the high draft with one lookup before deciding it cannot tell.
      if (claimTitle(call.user) === F.high.title && ++highTurns === 1) {
        return toolCalls([{ id: "look_1", name: "read_file", args: { path: "src/billing/tax.ts", startLine: 1, endLine: 5 } }]);
      }
      return grades(call.user, (t) => (t === F.high.title ? "likely" : t === preexisting.title ? "pre_existing" : "confirmed"));
    });
    const { review, findings } = await waitForReview(shard, reviewId);
    const byTitle = (title: string) => findings.find((f: any) => f.title === title);
    expect(byTitle(F.high.title)).toMatchObject({ status: "dismissed", critiqueGrade: "likely", severity: "high", verifier: { verdict: "undetermined", lookups: 1, rounds: 1, calls: 2 } });
    expect(byTitle(preexisting.title)).toMatchObject({ status: "dismissed", critiqueGrade: "proven", verifier: { verdict: "confirmed", introducedByPr: false } });
    expect(byTitle(F.unusedImport.title)).toMatchObject({ status: "posted", critiqueGrade: "proven", severity: "low" });
    // Nothing serious was posted, but a serious draft is unresolved: never an approval.
    expect(review).toMatchObject({ verdict: "partial", findingsPosted: 1 });
    const second = llm.of("critique").filter((c) => claimTitle(c.user) === F.high.title)[1]!;
    expect(second.messages.some((m) => m.role === "tool" && String(m.content).includes("computeTax"))).toBe(true);
    const body = github.reviews()[0]!.body.body as string;
    expect(body).toContain("### Needs a human look");
    expect(body).toContain("### Pre-existing issues");
    expect(body).toContain("Invoice id is never validated");
    const trace = await r2Json(`traces/verify-default/${reviewId}/critique.json`);
    const high = trace.outcome.verifications.find((v: any) => v.findingId === byTitle(F.high.title)._id);
    expect(high).toMatchObject({ status: "verified", lookupRounds: 1, lookups: [{ tool: "read_file", ok: true }] });
  });

  it("leaves drafts without a verdict when verification runs out of time", async () => {
    const shard = "org:critique-timeout";
    const slow = { ...F.high };
    const weak = { ...F.unusedImport, title: "Blank line added", line: 3, severity: "medium", confidence: 0.45 };
    const graded = { ...F.logIgnored };
    const { reviewId, github, llm } = await startReview(
      shard,
      INVOICE_DIFF,
      4,
      { budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 0.5 } },
      (call, signal) => {
        if (call.kind === "turn1") return submit([slow, weak, graded]);
        if (call.kind === "critique") {
          if (call.user.includes(graded.title)) return grades(call.user, () => "confirmed");
          return hang(signal); // runs into the verification deadline (4 s)
        }
        throw new Error(`unexpected ${call.kind}`);
      },
    );

    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed", verdict: "partial", findingsPosted: 1 });
    expect(llm.of("critique").length).toBeGreaterThanOrEqual(3);
    const byTitle = (title: string) => findings.find((f: any) => f.title === title);
    expect(byTitle(slow.title)).toMatchObject({ status: "dismissed", critiqueGrade: "unverified", verifier: { failed: true } });
    expect(byTitle(weak.title)).toMatchObject({ status: "dismissed", critiqueGrade: "unverified", verifier: { failed: true } });
    expect(byTitle(graded.title)).toMatchObject({ status: "posted", critiqueGrade: "proven" });

    const critiqueTrace = await r2Json(`traces/critique-timeout/${reviewId}/critique.json`);
    expect(critiqueTrace.outcome.verifications.map((b: any) => b.status).sort()).toEqual(["failed", "failed", "verified"]);
    expect(critiqueTrace.outcome.ungradedIds).toHaveLength(2);
    const [submitted] = github.reviews();
    expect(submitted!.body.event).toBe("COMMENT");
    expect(submitted!.body.body).toMatch(/verifier: 2 item\(s\) without a verdict \(.*\); never posted inline/);
    // The serious one is listed for a human; the weak one is not.
    expect(submitted!.body.body).toContain("### Needs a human look");
    expect(submitted!.body.body).not.toContain("Blank line added");
    expect(github.checkRuns()[1]!.body).toMatchObject({ status: "completed" });
  });

  it("keeps an unconfirmed absence as a draft and reports the partial review", async () => {
    const shard = "org:missing-tree";
    const { reviewId, github } = await startReview(shard, INVOICE_DIFF, 60, { budget: { minThinkingSeconds: 0.1, degradedCallSeconds: 1 } }, call => {
      if (call.kind === "turn1") return submit([{ ...F.high, body: "src/tax.ts does not exist." }]);
      if (call.kind === "critique") return grades(call.user, () => "confirmed");
      throw new Error(`unexpected ${call.kind}`);
    }, { truncatedTree: true });
    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ verdict: "partial", findingsPosted: 0 });
    expect(findings[0]).toMatchObject({ status: "draft" });
    expect(findings[0]).not.toHaveProperty("critiqueGrade");
    expect(github.reviews()[0]!.body.body).toContain("Withheld 1 draft because the head tree could not confirm file absence");
  });

  it("folds inline comments into the summary when GitHub rejects them, and still finalizes the check run", async () => {
    const shard = "org:critique-fallback";
    const { reviewId, github } = await startReview(
      shard,
      INVOICE_DIFF,
      60,
      { budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 1 } },
      (call) => {
        if (call.kind === "turn1") return submit([F.logIgnored]);
        if (call.kind === "critique") return grades(call.user, () => "confirmed");
        throw new Error(`unexpected ${call.kind}`);
      },
      { rejectInline: true },
    );
    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed", verdict: "comment", githubReviewId: 777, findingsPosted: 1 });
    const [first, second] = github.reviews();
    expect(first!.body.comments).toHaveLength(1);
    expect(second!.body).toMatchObject({ event: "COMMENT" });
    expect(second!.body).not.toHaveProperty("comments");
    expect(second!.body.body).toContain("### More findings\n\n- **🟠 Medium** `src/billing/invoice.ts:6` — Result of `log()` is ignored");
    expect(findings[0]).toMatchObject({ status: "posted", critiqueGrade: "proven" });
    expect(findings[0]).not.toHaveProperty("githubCommentId");
    expect(findings[0]?.publication).toBe("summary");
    expect(github.checkRuns()[1]!.body).toMatchObject({ status: "completed", conclusion: "failure" });
  });

  it("applies the review profile: org defaults, repository layer and .prunae.yaml from the PR base", async () => {
    const shard = "org:review-profile";
    // Org defaults: behaviour and models come back through `profiles:getOrgDefaults`.
    await ok("mutation", "profiles:setOrgDefaults", { values: { "verify.min_confidence": 0.95, "models.review.reasoning": "none" } }, shard);
    const policy = [
      "review:",
      "  level: quiet            # max 5 inline, floor high, nits off",
      "  comments:",
      "    max_inline: 1",
      "  passes:",
      "    system: false",
      "  budget:",
      "    time_seconds: 900     # a cost key: ignored under repoFileOverrides: behavior",
      "  paths:",
      '    ignore: ["src/api/**"]',
      "  instructions: Always check rounding.",
      "  colour: red",
      "",
    ].join("\n");
    const { reviewId, github, llm } = await startReview(
      shard,
      INVOICE_DIFF + ROUTES_DIFF,
      60,
      { budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 1 } },
      (call) => {
        if (call.kind === "turn1") return submit([F.high, F.logIgnored, F.unusedImport]);
        if (call.kind === "critique") return grades(call.user, (title) => (title === F.logIgnored.title ? "likely" : "confirmed"));
        throw new Error(`unexpected ${call.kind}`);
      },
      { baseSha: "2f".repeat(20), baseFiles: { ".prunae.yaml": policy } },
    );
    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed", filesReviewed: 1 });

    // paths.ignore left the routes file out; instructions reached the part; org reasoning reached the call.
    expect(llm.of("turn1")).toHaveLength(1);
    expect(llm.of("turn1")[0]!.user).toContain("Always check rounding.");
    expect(llm.of("turn1")[0]!.reasoningEffort).toBe("none");

    const byTitle = (title: string) => findings.find((f: any) => f.title === title);
    // A likely finding is not posted under the default verify.inline (confirmed_only).
    expect(byTitle(F.logIgnored.title)).toMatchObject({ status: "dismissed", critiqueGrade: "likely" });
    // nits: off (quiet) drops the low finding.
    expect(byTitle(F.unusedImport.title)).toMatchObject({ status: "dismissed", critiqueGrade: "proven" });
    expect(byTitle(F.unusedImport.title).groupKey).toMatch(/^nit:/);
    expect(byTitle(F.high.title)).toMatchObject({ status: "posted" });

    const [submitted] = github.reviews();
    expect(submitted!.body.comments).toHaveLength(1);
    expect(submitted!.body.body).toContain("profile: quiet (.prunae.yaml) · max 1 inline · floor high · nits off · whole-PR pass off · 1 ignored glob");
    expect(submitted!.body.body).toContain("review.budget.time_seconds: ignored");
    expect(submitted!.body.body).toContain("review.colour: unknown setting");
    expect(submitted!.body.body).toContain("1 low/info finding(s) not posted (nits: off)");

    const prepared = await r2Json(`traces/review-profile/${reviewId}/prepare.json`);
    expect(prepared.profile).toMatchObject({ level: "quiet", repoFileOverrides: "behavior" });
    expect(prepared.profile.sources).toMatchObject({
      level: "file",
      "comments.max_inline": "file",
      "budget.time_seconds": "repo",
      "verify.min_confidence": "org",
      "models.review.reasoning": "org",
      "models.review.model": "repo",
      "comments.min_severity": "default",
    });
    // The repository's 60 s budget stands: the file's 900 s was ignored.
    expect(prepared.plan.timeBudgetMs).toBe(60_000);
    expect(prepared.excluded).toEqual([{ path: "src/api/routes.ts", reason: "excluded", detail: "src/api/**" }]);
    const trace = await r2Json(`traces/review-profile/${reviewId}/trace.json`);
    expect(trace.diagnostics.sidePasses).toEqual([
      { stage: "system_pass", status: "not_run", reason: "disabled by the review profile" },
      { stage: "security_pass", status: "not_run", reason: "fewer than 2 parts" },
    ]);
    const critiqueTrace = await r2Json(`traces/review-profile/${reviewId}/critique.json`);
    expect(critiqueTrace.policy).toMatchObject({ inline: "confirmed_only", likelyMinConfidence: 0.95, humanLookMinConfidence: 0.7 });
  });

  it("caps verified drafts at maxVerifiedDrafts without marking the review partial", async () => {
    const shard = "org:critique-cap";
    const { reviewId, github, llm } = await startReview(
      shard,
      INVOICE_DIFF,
      60,
      { budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 1 }, maxVerifiedDrafts: 1 },
      (call) => {
        if (call.kind === "turn1") return submit([F.unusedImport, F.high, F.logIgnored]);
        if (call.kind === "critique") return grades(call.user, () => "confirmed");
        throw new Error(`unexpected ${call.kind}`);
      },
    );
    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review).toMatchObject({ status: "completed", verdict: "request_changes", findingsPosted: 1 });
    // Only the highest-severity draft (F.high) reached the verifier.
    expect(llm.of("critique")).toHaveLength(1);
    expect(claimTitle(llm.of("critique")[0]!.user)).toBe(F.high.title);
    const byTitle = (title: string) => findings.find((f: any) => f.title === title);
    expect(byTitle(F.high.title)).toMatchObject({ status: "posted", critiqueGrade: "proven" });
    expect(byTitle(F.logIgnored.title)).toMatchObject({ status: "dismissed", critiqueGrade: "dismissed" });
    expect(byTitle(F.unusedImport.title)).toMatchObject({ status: "dismissed", critiqueGrade: "dismissed" });
    const trace = await r2Json(`traces/critique-cap/${reviewId}/critique.json`);
    expect(trace.outcome.ungradedIds).toEqual([]);
    const body = github.reviews()[0]!.body.body as string;
    expect(body).toContain("verifier: 1 draft(s) checked, 1 confirmed, 2 refuted or dropped");
    expect(body).toContain("verifier: capped at 1 of 3 distinct draft(s) (2 lower-priority draft(s) skipped)");
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("critique and publication building blocks", () => {
  it("pairs the actual replacement within a hunk and refuses ambiguous blocks", () => {
    const diff = [
      "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,6 +1,7 @@",
      "-a", "+b", " unchanged", "-c", "-d", "+e", "+  f", " separator", "-g", "+h", "+i", "",
    ].join("\n");
    const file = parseUnifiedDiff(diff)[0]!;
    expect(replacementLine(file, 1)).toEqual({ line: 1, content: "b" });
    expect(replacementLine(file, 2)).toBeNull();
    expect(replacementLine(file, 4)).toEqual({ line: 4, content: "  f" });
    expect(replacementLine(file, 6)).toBeNull();
    expect(replacementInRange(file, 2, 4)).toEqual({ line: 3, content: "e" });
    expect(replacementInRange(file, 1, 3)).toEqual({ line: 1, content: "b" });
    expect(replacementInRange(file, 5, 6)).toBeNull();
    expect(replacementInRange(file, 1, RECHECK_MAX_RANGE_LINES)).toEqual({ line: 1, content: "b" }); // 12 lines
    expect(replacementInRange(file, 1, 1 + RECHECK_MAX_RANGE_LINES)).toBeNull(); // 13 lines
    expect(replacementInRange(file, 4, 2)).toBeNull();
  });

  it("excerpts the diff around a finding, keeping the lines it replaced", () => {
    const [file] = parseUnifiedDiff(INVOICE_DIFF);
    const text = hunkExcerpt(file, 5, undefined, 0);
    expect(text).toContain("@@ -1,6 +1,7 @@");
    expect(text).toContain("-  const total = amount;");
    expect(text).toContain("+  const total = amount + computeTax(amount);");
    expect(text).not.toContain("return { id, total }");
    expect(hunkExcerpt(file, 90, undefined)).toBe("");
  });

  it("carries forward threaded and blocking earlier findings, not summary-only notes", () => {
    const prior = (id: string, severity: Severity, threaded: boolean, line: number) => ({
      id, path: "src/billing/invoice.ts", line, severity, category: "correctness", confidence: 0.9,
      title: `Earlier finding ${id}`, body: "Still there.", ...(threaded ? { threaded } : {}),
    });
    const base = { findings: [], files: parseUnifiedDiff(INVOICE_DIFF), filesChanged: 1, filesReviewed: 1, filesSkipped: 0, filesExcluded: 0, skippedFiles: [] };
    const notes = planPublication({ ...base, priorOpen: [prior("n1", "low", false, 2), prior("n2", "medium", false, 6)] });
    expect(notes).toMatchObject({ verdict: { verdict: "approve" }, checkRun: { conclusion: "success" } });
    expect(notes.body).not.toContain("Carried-forward");

    const open = planPublication({ ...base, priorOpen: [prior("t1", "low", true, 2), prior("h1", "high", false, 6)] });
    expect(open).toMatchObject({ verdict: { verdict: "request_changes", carried: 2 }, checkRun: { conclusion: "failure" } });
    expect(open.body).toContain("Earlier finding t1");
    expect(open.body).toContain("Earlier finding h1");

    // A draft repeating a summary-only note is posted again as fresh, not dropped as a repeat.
    const draft = { ...prior("d1", "medium", false, 6), title: "Earlier finding n2", category: "correctness" };
    const again = planPublication({ ...base, findings: [draft], priorOpen: [prior("n2", "medium", false, 6)] });
    expect(again.counts).toMatchObject({ posted: 1, repeats: 0, carried: 0 });
    expect(again.verdict).toMatchObject({ verdict: "comment", total: 1 });
  });

  it("raises an open finding that a repeat rates higher, and never lowers one", () => {
    const at = (id: string, severity: Severity) => ({ id, severity, path: "src/billing/invoice.ts", line: 5, category: "correctness", confidence: 0.9, title: "Tax is not rounded", body: "Cents." });
    const plan = (prior: Severity, ...drafts: Severity[]) => planPublication({
      findings: drafts.map((s, i) => at(`d${i}`, s)), priorOpen: [{ ...at("old", prior), threaded: true }],
      files: parseUnifiedDiff(INVOICE_DIFF), filesChanged: 1, filesReviewed: 1, filesSkipped: 0, filesExcluded: 0, skippedFiles: [],
    });
    const raised = plan("low", "medium", "high");
    expect(raised).toMatchObject({
      event: "REQUEST_CHANGES", withdrawRequest: false, raised: [{ priorId: "old", severity: "high" }],
      verdict: { verdict: "request_changes", carriedBlocking: 1 }, counts: { posted: 0, repeats: 2, carried: 1 },
    });
    expect(plan("low", "medium").withdrawRequest).toBe(false);
    expect(plan("high", "low")).toMatchObject({ event: "REQUEST_CHANGES", raised: [] });
  });

  it("recognizes a reworded fix from an earlier round without hiding an independent defect", () => {
    const base = { severity: "high" as const, confidence: 0.9, critiqueGrade: "proven" as const,
      path: "src/billing/invoice.ts", line: 6, category: "correctness", suggestion: "return Math.round(total);" };
    const prior = { ...base, id: "old", threaded: true, title: "Tax has fractional cents", body: "Precision loss." };
    const plan = planPublication({
      priorOpen: [prior],
      findings: [
        { ...base, id: "again", title: "Round invoice totals", body: "A cent is indivisible." },
        { ...base, id: "other", title: "Guard unsafe integers", body: "Large invoices overflow.", suggestion: "checkLimit(total);" },
      ],
      files: parseUnifiedDiff(INVOICE_DIFF), filesChanged: 1, filesReviewed: 1, filesSkipped: 0, filesExcluded: 0, skippedFiles: [],
    });
    expect(plan.counts).toMatchObject({ posted: 1, repeats: 1, carried: 1 });
    expect(plan.comments.map(c => c.findingIds)).toEqual([["other"]]);
  });

  it("posts one comment for a defect two passes explained in other words", () => {
    const at = { severity: "high" as const, confidence: 0.9, critiqueGrade: "proven" as const };
    const file = parseUnifiedDiff(INVOICE_DIFF)[0]!;
    const line = file.hunks[0]!.lines.find((l) => l.kind === "add")!.newLine!;
    const suggestion = "  const minutes: number = Math.floor(seconds / 60);";
    const plan = planPublication({
      findings: [
        { ...at, path: file.newPath, line, id: "a", category: "api-contract", title: "Function does not typecheck: number assigned to string", body: "tsc rejects it.", suggestion },
        { ...at, path: file.newPath, line, id: "b", confidence: 0.7, category: "correctness", title: "Type annotation on minutes fails strict build", body: "The build breaks.", suggestion },
      ],
      files: parseUnifiedDiff(INVOICE_DIFF),
      filesChanged: 1,
      filesReviewed: 1,
      filesSkipped: 0,
      filesExcluded: 0,
      skippedFiles: [],
    });
    expect(plan.comments.map((c) => c.findingIds)).toEqual([["a"]]);
    expect(plan.duplicates).toEqual([{ keptId: "a", droppedId: "b" }]);
    expect(plan.updates.find((u) => u.findingId === "b")).toMatchObject({ status: "dismissed" });
  });

  it("withdraws the request for changes only when a complete review leaves nothing above low", () => {
    const finding = (severity: "high" | "medium" | "low" | "info", id: string = severity) =>
      ({ id, path: "src/billing/invoice.ts", line: 5, severity, category: "correctness", confidence: 0.9, title: `Defect ${id}`, body: `Body ${id}` });
    const plan = (input: Partial<Parameters<typeof planPublication>[0]>) => planPublication({
      findings: [], files: parseUnifiedDiff(INVOICE_DIFF), filesChanged: 1, filesReviewed: 1, filesSkipped: 0, filesExcluded: 0, skippedFiles: [], ...input,
    }).withdrawRequest;
    expect(plan({ findings: [finding("low")] })).toBe(true);
    expect(plan({ findings: [finding("info")] })).toBe(true);
    expect(plan({ findings: [finding("medium")] })).toBe(false);
    expect(plan({ findings: [finding("high")] })).toBe(false);
    // Open findings of earlier rounds count as well.
    expect(plan({ priorOpen: [{ ...finding("low"), threaded: true }] })).toBe(true);
    expect(plan({ findings: [finding("low")], priorOpen: [{ ...finding("medium"), line: 1, threaded: true }] })).toBe(false);
    // An incomplete review withdraws nothing; a clean one approves instead.
    expect(plan({ findings: [finding("low")], incomplete: true })).toBe(false);
    expect(plan({ findings: [finding("low")], filesSkipped: 1 })).toBe(false);
    expect(plan({})).toBe(false);
  });

  it("plans a clean review as an approval and pairs comment ids per path", () => {
    const plan = planPublication({
      findings: [],
      files: parseUnifiedDiff(INVOICE_DIFF),
      filesChanged: 1,
      filesReviewed: 1,
      filesSkipped: 0,
      filesExcluded: 0,
      skippedFiles: [],
    });
    expect(plan).toMatchObject({ event: "APPROVE", comments: [], verdict: { verdict: "approve" }, checkRun: { conclusion: "success", title: "No issues found" } });

    const partial = planPublication({
      findings: [],
      files: parseUnifiedDiff(INVOICE_DIFF),
      filesChanged: 2,
      filesReviewed: 1,
      filesSkipped: 1,
      filesExcluded: 0,
      skippedFiles: ["src/api/routes.ts"],
    });
    expect(partial).toMatchObject({ event: "COMMENT", verdict: { verdict: "partial" }, checkRun: { conclusion: "neutral" } });
    expect(partial.body).toContain("### Not reviewed\n\n- `src/api/routes.ts`");

    expect(
      matchCommentIds(
        [{ path: "a.ts" }, { path: "b.ts" }, { path: "a.ts" }, { path: "c.ts" }],
        [
          { id: 12, path: "a.ts", inReplyToId: null },
          { id: 11, path: "b.ts", inReplyToId: null },
          { id: 10, path: "a.ts", inReplyToId: null },
          { id: 13, path: "a.ts", inReplyToId: 10 },
        ],
      ),
    ).toEqual([10, 11, 12, undefined]);
  });
});
