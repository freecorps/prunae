import { buildDiffLineIndex, isCommentable, parseUnifiedDiff } from "@freecorps/prunae-core";
import { manifest } from "./manifest.ts";
import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { GitHubClient } from "../src/github/client.ts";
import { RECHECK_SYSTEM_PROMPT, VERIFY_SYSTEM_PROMPT } from "../src/review/critique.ts";
import { DEGRADED_SYSTEM_PROMPT, PART_SYSTEM_PROMPT, SECURITY_PASS_PROMPT, SYSTEM_PASS_PROMPT } from "../src/review/prompts.ts";
import { restrictDelta } from "../src/review/incremental.ts";
import { getReviewRuntime, setReviewRuntime } from "../src/review/runtime.ts";

/** One logic pass with one lookup round per part: these scenarios script a single generation call per part. */
const SINGLE_PASS = { concernPasses: ["logic"], lookupRounds: 1, intentPass: false, fixRegressionPass: false } as const;


/**
 * Follow-up rounds (#18): a push supersedes the in-flight review, a normal push reviews only the new commits and never
 * re-posts a still-open finding, a force-push falls back to the full PR diff, and the deterministic secret scanner
 * reports a leaked credential (masked) even when the model finds nothing.
 */

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
/** A signed-in member of `shard`'s organization (test tokens: `user:<sub>|<email>|<name>|<org>`). */
const userOf = (shard: string) => ({
  authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});
const LLM_HOST = "https://llm.test/v1";
const MODEL = "deepseek-v4.1-flash";
const GH_TOKEN = "ghs_incrementalreviewtoken0123456789";
const PR = 12;
const GITHUB_REPO_ID = 5151;

const BASE_SHA = "0000000000000000000000000000000000000b0e";
/** The base branch after more commits landed on it. */
const NEW_BASE = "0000000000000000000000000000000000000bee";
const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const H3 = "3333333333333333333333333333333333333333";

// Assembled at runtime so no secret-shaped literal is committed.
const LEAKED = ["gh", "p_", "R8vKq2LmZ9xT4bWn7YcH3jDf6GpS1aEu5NkV"].join("");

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

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 18_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const TERMINAL = ["completed", "failed", "canceled"];

function waitForReview(shard: string, reviewId: string): Promise<any> {
  return waitFor(
    () => ok("query", "reviews:get", { reviewId }, shard),
    (v) => TERMINAL.includes(v.review.status),
  );
}

async function r2Json(key: string): Promise<any> {
  const object = await env.EMBER_FILES.get(key);
  expect(object, `R2 object ${key}`).not.toBeNull();
  return object!.json();
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------------------------------
// Repository content and diffs
// ---------------------------------------------------------------------------------------------------------------

const HEAD_FILES: Record<string, string> = {
  "src/billing/invoice.ts": [
    'import { log } from "./log";',
    'import { computeTax } from "./tax";',
    "",
    "export function createInvoice(id: string, amount: number) {",
    "  const total = amount + computeTax(amount);",
    '  return { id, total, currency: "EUR" };',
    "}",
    "",
  ].join("\n"),
  "src/billing/tax.ts": ["export const RATE = 0.21;", "", "export function computeTax(amount: number): number {", "  return amount * RATE;", "}", ""].join("\n"),
  "src/billing/log.ts": "export function log(message: string) {\n  console.log(message);\n}\n",
  "src/api/routes.ts": "export function route(path: string) {\n  return decodeURIComponent(path);\n}\n",
  "src/config.ts": `export const token = "${LEAKED}";\nexport const region = "eu";\n`,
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

/** The commits pushed after H1: invoice.ts line 6 and tax.ts. */
const DELTA_INVOICE = [
  "diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts",
  "index 2222222..5555555 100644",
  "--- a/src/billing/invoice.ts",
  "+++ b/src/billing/invoice.ts",
  "@@ -4,4 +4,4 @@",
  " export function createInvoice(id: string, amount: number) {",
  "   const total = amount + computeTax(amount);",
  "-  return { id, total };",
  '+  return { id, total, currency: "EUR" };',
  " }",
  "",
].join("\n");

const DELTA_TAX = [
  "diff --git a/src/billing/tax.ts b/src/billing/tax.ts",
  "index 6666666..7777777 100644",
  "--- a/src/billing/tax.ts",
  "+++ b/src/billing/tax.ts",
  "@@ -1,3 +1,3 @@",
  "-export const RATE = 0.2;",
  "+export const RATE = 0.21;",
  " ",
  " export function computeTax(amount: number): number {",
  "",
].join("\n");

const FULL_INVOICE_H2 = [
  "diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts",
  "index 1111111..5555555 100644",
  "--- a/src/billing/invoice.ts",
  "+++ b/src/billing/invoice.ts",
  "@@ -1,6 +1,7 @@",
  ' import { log } from "./log";',
  '+import { computeTax } from "./tax";',
  " ",
  " export function createInvoice(id: string, amount: number) {",
  "-  const total = amount;",
  "-  return { id, total };",
  "+  const total = amount + computeTax(amount);",
  '+  return { id, total, currency: "EUR" };',
  " }",
  "",
].join("\n");

const SECRET_DIFF = [
  "diff --git a/src/config.ts b/src/config.ts",
  "new file mode 100644",
  "index 0000000..8888888",
  "--- /dev/null",
  "+++ b/src/config.ts",
  "@@ -0,0 +1,2 @@",
  `+export const token = "${LEAKED}";`,
  '+export const region = "eu";',
  "",
].join("\n");

// ---------------------------------------------------------------------------------------------------------------
// Fake GitHub
// ---------------------------------------------------------------------------------------------------------------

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
  accept: string;
  body: any;
}

interface FakeRepo {
  refuseDiff?: boolean;
  renameTree?: "identical" | "edited" | "truncated" | "unavailable";
  /** The PR's current head. */
  head: string;
  /** What the next reads of the PR answer as its head instead; `null` is an outage. */
  headReads?: (string | null)[];
  /** Full PR diff per head. */
  prDiffs: Record<string, string>;
  /** Files of the PR's manifest per head, when GitHub left some out of the diff. */
  prManifests?: Record<string, string>;
  /** `base...head` → comparison status and unified diff. */
  compares: Record<string, { status: "ahead" | "behind" | "identical" | "diverged"; manifestDiff?: string; diff?: string }>;
}

function fakeGitHub(repo: FakeRepo) {
  const calls: GitHubCall[] = [];
  const submitted = new Map<number, { commitId: string; body: string; event: string; comments: { path: string; line: number; body: string }[] }>();
  let nextReviewId = 700;
  let nextCheckRun = 9100;
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const accept = new Headers(init.headers).get("accept") ?? "";
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as any) : null;
    calls.push({ method, path: url.pathname, accept, body });
    const prefix = "/repos/acme/app";
    const path = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;

    if (path.endsWith("/files")) {
      const rows = manifest(repo.prManifests?.[repo.head] ?? repo.prDiffs[repo.head] ?? "");
      if (!repo.refuseDiff) return json(rows);
      const page = Number(url.searchParams.get("page") ?? 1);
      const reply = json(rows.slice((page - 1) * 100, page * 100).map(f => f.status === "renamed"
        ? { ...f, patch: null, sha: "head-blob" }
        : { ...f, patch: "@@ -1 +1 @@\n-old\n+new" }));
      if (page * 100 < rows.length) {
        url.searchParams.set("page", String(page + 1));
        reply.headers.set("Link", '<' + url.href + '>; rel="next"');
      }
      return reply;
    }
    if (repo.refuseDiff && path === `/pulls/${PR}` && accept.includes("diff")) return json({ message: "Diff too large" }, 406);
    if (path === `/pulls/${PR}`) {
      if (accept.includes("diff")) return new Response(repo.prDiffs[repo.head] ?? "", { status: 200 });
      const headRead = repo.headReads?.shift();
      if (headRead === null) return json({ message: "Not Found" }, 404);
      return json({
        id: 1,
        node_id: "PR_1",
        number: PR,
        title: "Invoices with tax",
        body: "",
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        html_url: `https://github.com/acme/app/pull/${PR}`,
        user: { login: "octo", type: "User" },
        base: { ref: "main", sha: BASE_SHA, repo: { full_name: "acme/app" } },
        head: { ref: "feat/tax", sha: headRead ?? repo.head, repo: { full_name: "acme/app" } },
        labels: [],
        additions: 3,
        deletions: 2,
        changed_files: manifest(repo.prDiffs[repo.head] ?? "").length,
        commits: 1,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-02T00:00:00Z",
      });
    }
    if (path.startsWith("/compare/")) {
      const key = decodeURIComponent(path.slice("/compare/".length));
      const compare = repo.compares[key];
      if (!compare) return json({ message: "Not Found" }, 404);
      if (accept.includes("diff")) return new Response(compare.diff ?? "", { status: 200 });
      return json({
        status: compare.status,
        ahead_by: compare.status === "ahead" ? 1 : 0,
        behind_by: compare.status === "behind" || compare.status === "diverged" ? 1 : 0,
        total_commits: 1,
        merge_base_commit: { sha: repo.renameTree ? H3 : BASE_SHA },
        commits: [],
        files: manifest(compare.manifestDiff ?? compare.diff ?? ""),
      });
    }
    if (path.startsWith("/contents/")) {
      const file = decodeURIComponent(path.slice("/contents/".length));
      const text = HEAD_FILES[file];
      if (text === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", path: file, sha: `blob-${file}`, size: text.length, encoding: "base64", content: utf8Base64(text) });
    }
    if (path.startsWith("/git/trees/")) {
      if (repo.renameTree && path === "/git/trees/" + H3) {
        if (repo.renameTree === "unavailable") return json({ message: "Not Found" }, 404);
        return json({ sha: H3, truncated: repo.renameTree === "truncated",
          tree: [{ path: "old.ts", type: "blob", mode: "100644", sha: repo.renameTree === "edited" ? "old-blob" : "head-blob" }] });
      }
      return json({
        sha: repo.head,
        truncated: false,
        tree: Object.entries(HEAD_FILES).map(([p, text]) => ({ path: p, mode: "100644", type: "blob", sha: `blob-${p}`, size: text.length })),
      });
    }
    if (path === `/pulls/${PR}/reviews` && method === "POST") {
      // As GitHub: one comment outside the pull request's own diff rejects the whole review.
      const index = buildDiffLineIndex(parseUnifiedDiff(repo.prDiffs[body.commit_id] ?? ""));
      if ((body.comments ?? []).some((c: any) => !isCommentable(index, c.path, c.line, c.side))) {
        return json({ message: "Unprocessable Entity", errors: ["Line could not be resolved"] }, 422);
      }
      const id = nextReviewId++;
      submitted.set(id, { commitId: body.commit_id, body: body.body, event: body.event, comments: body.comments ?? [] });
      return json({
        id,
        node_id: `PRR_${id}`,
        state: "COMMENTED",
        body: body.body,
        commit_id: body.commit_id,
        html_url: `https://github.com/acme/app/pull/${PR}#pullrequestreview-${id}`,
        submitted_at: "2026-12-02T00:00:00Z",
      });
    }
    const listed = /^\/pulls\/\d+\/reviews\/(\d+)\/comments$/.exec(path);
    if (listed) {
      const comments = submitted.get(Number(listed[1]))?.comments ?? [];
      return json(
        comments.map((c, i) => ({
          id: Number(listed[1]) * 100 + i,
          node_id: `PRRC_${i}`,
          body: c.body,
          path: c.path,
          in_reply_to_id: null,
          user: { login: "prunae[bot]", type: "Bot" },
          html_url: "https://github.com/acme/app/pull/1",
          created_at: "2026-12-02T00:00:00Z",
        })),
      );
    }
    if (path === "/check-runs" && method === "POST") {
      const id = nextCheckRun++;
      return json({ id, name: "prunae/review", head_sha: body.head_sha, status: "in_progress", conclusion: null, html_url: null, details_url: null }, 201);
    }
    if (path.startsWith("/check-runs/") && method === "PATCH") {
      return json({ id: Number(path.slice("/check-runs/".length)), name: "prunae/review", head_sha: repo.head, status: "completed", conclusion: "neutral", html_url: null, details_url: null });
    }
    return json({ message: `unexpected ${method} ${url.pathname}` }, 404);
  };
  const reviewsFor = (sha: string) => [...submitted.values()].filter((r) => r.commitId === sha);
  const prDiffFetches = () => calls.filter((c) => c.path === `/repos/acme/app/pulls/${PR}` && c.accept.includes("diff"));
  const compareCalls = (key: string) => calls.filter((c) => c.path === `/repos/acme/app/compare/${key}`);
  return { calls, fetch, submitted, reviewsFor, prDiffFetches, compareCalls };
}

// ---------------------------------------------------------------------------------------------------------------
// Scripted LLM
// ---------------------------------------------------------------------------------------------------------------

const USAGE = { prompt_tokens: 800, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function toolCall(name: string, args: unknown): Response {
  return sse([
    {
      id: "c1",
      model: MODEL,
      choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_0", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }],
    },
    { id: "c1", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: USAGE },
  ]);
}

const submit = (findings: unknown[], summary = "ok") => toolCall("submit_review", { findings, summary });

/** Confirms the claim, citing its own location and the invoice line this PR changed. */
function confirmed(user: string): Response {
  const at = /^Location: (\S+?):(\d+)/m.exec(user);
  const lines = [...(at ? [`${at[1]}:${at[2]}`] : []), "src/billing/invoice.ts:5"];
  return toolCall("submit_verdict", { verdict: "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: lines, reason: "the quoted line shows it" });
}

/** The verifier's answer to a draft. A test may replace it. */
let verdictOf: (user: string) => Response = confirmed;

type Kind = "degraded" | "part" | "system" | "security" | "critique";

interface LlmCall {
  kind: Kind;
  user: string;
}

function fakeLlm(onPart: (call: LlmCall) => Response | Promise<Response>, recheckLine?: number) {
  const calls: LlmCall[] = [];
  const fetch: FetchLike = async (_input, init) => {
    const body = JSON.parse(String(init.body));
    const messages = body.messages as { role: string; content: string | null }[];
    const system = messages[0]?.content ?? "";
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    const kind: Kind =
      system === DEGRADED_SYSTEM_PROMPT ? "degraded" : system === PART_SYSTEM_PROMPT
        ? "part"
        : system === SYSTEM_PASS_PROMPT
          ? "system"
          : system === SECURITY_PASS_PROMPT
            ? "security"
            : system === VERIFY_SYSTEM_PROMPT || system === RECHECK_SYSTEM_PROMPT
              ? "critique"
              : (() => {
                  throw new Error(`unexpected prompt: ${system.slice(0, 60)}`);
                })();
    const call = { kind, user };
    calls.push(call);
    if (kind === "critique" && system === RECHECK_SYSTEM_PROMPT) {
      return recheckLine
        ? toolCall("submit_fix_verdict", { verdict: "fixed", deciding_lines: [`src/billing/invoice.ts:${recheckLine}`], reason: "The response includes currency." })
        : toolCall("submit_fix_verdict", { verdict: "undetermined", deciding_lines: [], reason: "Cannot tell." });
    }
    if (kind === "critique") return verdictOf(user);
    if (kind !== "part") return submit([]);
    return onPart(call);
  };
  return { calls, fetch, parts: () => calls.filter((c) => c.kind === "part") };
}

// ---------------------------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------------------------

async function setup(shard: string, repo: FakeRepo, onPart: (call: LlmCall) => Response | Promise<Response>, recheckLine?: number) {
  const github = fakeGitHub(repo);
  const llm = fakeLlm(onPart, recheckLine);
  setReviewRuntime({
    generation: SINGLE_PASS,
    github: () => new GitHubClient({ auth: { token: GH_TOKEN }, fetch: github.fetch, sleep: async () => undefined }),
    llmFetch: llm.fetch,
    budget: { hedgeAfterSeconds: 60, minThinkingSeconds: 0.1, degradedCallSeconds: 1 },
  });
  const repoId = await ok(
    "mutation",
    "repos:upsert",
    { githubRepoId: GITHUB_REPO_ID, owner: "acme", name: "app", defaultBranch: "main", enabled: true, autoReview: true },
    shard,
  );
  const endpointId = await ok(
    "mutation",
    "endpoints:create",
    { name: "review-llm", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 8 },
    shard,
  );
  await run("reviews:configurePipeline", { repoId, endpointId, reviewModel: MODEL, timeBudgetSeconds: 60 }, shard);
  return { repoId, endpointId, github, llm };
}

/** What `ember/http.ts` sends for a `pull_request` event. */
function push(shard: string, headSha: string, trigger: "opened" | "synchronize", baseSha = BASE_SHA) {
  return run(
    "reviews:enqueueFromWebhook",
    {
      githubRepoId: GITHUB_REPO_ID,
      fullName: "acme/app",
      defaultBranch: "main",
      prNumber: PR,
      prTitle: "Invoices with tax",
      prAuthor: "octo",
      baseSha,
      headSha,
      trigger,
    },
    shard,
  );
}

const ROUNDING = {
  path: "src/billing/invoice.ts",
  line: 5,
  severity: "high",
  category: "correctness",
  confidence: 0.92,
  title: "Tax is added to totals without rounding",
  body: "computeTax returns amount * RATE unrounded, so totals carry fractional cents.",
  evidence: "const total = amount + computeTax(amount);",
  quote: "  const total = amount + computeTax(amount);",
};

const RATE_BUMP = {
  path: "src/billing/tax.ts",
  line: 1,
  severity: "medium",
  category: "correctness",
  confidence: 0.9,
  title: "Tax rate changed without a migration for open invoices",
  body: "Invoices created before the deploy are recomputed at 21%.",
  evidence: "export const RATE = 0.21;",
  quote: "export const RATE = 0.21;",
};

afterEach(() => {
  setReviewRuntime(null);
  verdictOf = confirmed;
});

// ---------------------------------------------------------------------------------------------------------------

describe("incremental follow-up reviews", () => {
  it("schedules one recovery for an automatic round that ran out of quota", async () => {
    const shard = "org:quota-resume";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF }, compares: {} };
    const { github, repoId, endpointId, llm } = await setup(shard, repo, () => submit([]));
    setReviewRuntime({ ...getReviewRuntime(), llmFetch: async () => json({ error: { message: "quota exhausted" } }, 402) });
    const { reviewId } = await push(shard, H1, "opened");
    const done = await waitForReview(shard, reviewId);
    expect(done.review.verdict).toBe("partial");
    const endpoint = await ok("query", "endpoints:get", { endpointId }, shard);
    expect(endpoint.exhaustedUntil).toBeGreaterThan(Date.now() + 60_000);
    expect(done.review.quotaRetryAt).toBe(endpoint.exhaustedUntil + 5_000);
    expect(github.reviewsFor(H1)[0]?.body).toContain("One retry is scheduled");
    expect(await run("reviews:resumeQuota", { reviewId, draft: false }, shard)).toBeNull();
    await run("testSeed:makeRetryDue", { reviewId }, shard);
    setReviewRuntime({ ...getReviewRuntime(), llmFetch: llm.fetch });
    await ok("mutation", "endpoints:clearExhausted", { endpointId }, shard);
    const rounds = () => ok("query", "reviews:listByRepo", { repoId }, shard);
    repo.head = H2;
    await run("reviewPipeline:retryQuota", { reviewId }, shard);
    expect(await rounds()).toHaveLength(1);
    repo.head = H1;
    await run("reviewPipeline:retryQuota", { reviewId }, shard);
    await run("reviewPipeline:retryQuota", { reviewId }, shard);
    const resumed = await rounds();
    expect(resumed).toHaveLength(2);
    expect(resumed[0].resumeFrom).toBe(reviewId);
    const recovered = await waitForReview(shard, resumed[0]._id);
    expect(recovered.review).toMatchObject({ status: "completed", filesReviewed: 1, filesSkipped: 0 });
    expect(recovered.review.quotaRetryAt).toBeUndefined();
  });

  it("switches a capped comparison to the paged PR manifest when GitHub also refuses the full diff", async () => {
    const shard = "org:large-migration";
    const many = Array.from({ length: 301 }, (_, i) =>
      "diff --git a/f" + i + ".ts b/f" + i + ".ts\n@@ -1 +1 @@\n-old\n+new\n");
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: many.join("") },
      compares: { [H1 + "..." + H2]: { status: "ahead", manifestDiff: many.slice(0, 300).join("") } } };
    const { github } = await setup(shard, repo, () => submit([]));
    await waitForReview(shard, (await push(shard, H1, "opened")).reviewId);
    repo.refuseDiff = true;
    repo.head = H2;
    const done = await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(done.review).toMatchObject({ filesChanged: 301, filesReviewed: 301, filesSkipped: 0, diffMode: "full" });
    expect((await r2Json(done.review.r2TraceKey)).prepare).toMatchObject({ diffSource: "files", incrementalFallback: "compare_limit" });
    expect(github.reviewsFor(H2)[0]?.body).toContain("300-file limit");
  });

  it.each(["identical", "edited", "truncated", "unavailable"] as const)(
    "checks omitted rename patches against the merge base (%s)", async (renameTree) => {
      const shard = "org:rename-" + renameTree;
      const diff = "diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n" +
        "diff --git a/other.ts b/other.ts\n@@ -1 +1 @@\n-old\n+new\n";
      const repo: FakeRepo = { head: H1, refuseDiff: true, renameTree, prDiffs: { [H1]: diff },
        compares: { [BASE_SHA + "..." + H1]: { status: "diverged" } } };
      const { github } = await setup(shard, repo, () => submit([]));
      const done = await waitForReview(shard, (await push(shard, H1, "opened")).reviewId);
      expect(github.calls.filter(c => c.path.endsWith("/git/trees/" + H3))).toHaveLength(1);
      const pure = renameTree === "identical";
      expect(done.review).toMatchObject({ filesReviewed: 1, filesSkipped: pure ? 0 : 1, verdict: pure ? "approve" : "partial" });
      expect((await r2Json(done.review.r2TraceKey)).prepare.coverage.missing).toEqual(pure ? [] : ["new.ts"]);
    },
  );

  it("reviews available patches without claiming full coverage when the manifest is inconsistent", async () => {
    const shard = "org:unknown-manifest";
    // The manifest disagrees on invoice's line counts and omits tax entirely.
    const compare = { status: "ahead" as const, diff: DELTA_INVOICE + DELTA_TAX, manifestDiff: FULL_INVOICE_H2 };
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: compare } };
    await setup(shard, repo, () => submit([]));
    await waitForReview(shard, (await push(shard, H1, "opened")).reviewId);
    repo.head = H2;
    const result = await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(result.review).toMatchObject({ verdict: "partial", filesReviewed: 2, filesSkipped: 0 });
    expect(result.parts.flatMap((p: any) => p.files).sort()).toEqual(["src/billing/invoice.ts", "src/billing/tax.ts"]);
  });

  it("retries a missing incremental patch at the same head without repeating completed files", async () => {
    const shard = "org:retry-patch";
    const compare = { status: "ahead" as const, diff: DELTA_INVOICE, manifestDiff: DELTA_INVOICE + DELTA_TAX };
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: compare } };
    await setup(shard, repo, () => submit([]));
    await waitForReview(shard, (await push(shard, H1, "opened")).reviewId);
    repo.head = H2;
    const partial = await push(shard, H2, "synchronize");
    expect((await waitForReview(shard, partial.reviewId)).review.verdict).toBe("partial");
    compare.diff = compare.manifestDiff;
    const retry = await run("reviews:enqueueFromWebhook", {
      githubRepoId: GITHUB_REPO_ID, fullName: "acme/app", defaultBranch: "main", prNumber: PR,
      prTitle: "Invoices with tax", prAuthor: "octo", baseSha: BASE_SHA, headSha: H2, trigger: "mention", rest: true,
    }, shard);
    const done = await waitForReview(shard, retry.reviewId);
    expect(done.review).toMatchObject({ verdict: "approve", filesReviewed: 2, filesSkipped: 0, diffMode: "incremental" });
    expect(done.parts.flatMap((p: any) => p.files)).toEqual(["src/billing/tax.ts"]);
  });

  it("synchronize cancels the superseded in-flight review and its workflow", async () => {
    const shard = "org:incremental-cancel";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF + ROUTES_DIFF, [H2]: FULL_INVOICE_H2 + ROUTES_DIFF + DELTA_TAX }, compares: {} };
    let partCalls = 0;
    const { github } = await setup(shard, repo, async () => {
      partCalls += 1;
      if (partCalls === 1) await delay(1_500); // round 1 is still reviewing when the push arrives
      return submit([]);
    });

    const first = await push(shard, H1, "opened");
    expect(first).toMatchObject({ status: "enqueued", superseded: 0 });
    await waitFor(
      () => ok("query", "reviews:get", { reviewId: first.reviewId }, shard),
      (v) => v.review.status === "reviewing",
    );
    expect(await run("reviews:workflowState", { reviewId: first.reviewId }, shard)).toBe("running");

    repo.head = H2;
    const second = await push(shard, H2, "synchronize");
    expect(second).toMatchObject({ status: "enqueued", superseded: 1 });
    expect(second.priorReviewId).toBeUndefined(); // nothing completed yet: a full review

    // Canceled as soon as the new round sees that its push is the PR's current head.
    const canceled = await waitForReview(shard, first.reviewId);
    expect(canceled.review).toMatchObject({ status: "canceled", supersededBy: second.reviewId });
    expect(canceled.review.error).toContain("superseded");
    expect(await run("reviews:workflowState", { reviewId: first.reviewId }, shard)).toBe("canceled");

    const done = await waitForReview(shard, second.reviewId);
    expect(done.review).toMatchObject({ status: "completed", verdict: "approve", diffMode: "full" });
    expect(done.review.priorHeadSha).toBeUndefined();

    // The superseded round's still-running part finishes into a canceled review: nothing is posted for H1.
    await delay(1_800);
    expect((await ok("query", "reviews:get", { reviewId: first.reviewId }, shard)).review.status).toBe("canceled");
    expect(github.reviewsFor(H1)).toEqual([]);
    expect(github.reviewsFor(H2)).toHaveLength(1);

    // A re-sent synchronize for the same head supersedes nothing and is skipped.
    expect(await push(shard, H2, "synchronize")).toMatchObject({ status: "skipped", reason: "duplicate_head_sha" });
  });

  it("a normal push reviews only the new commits and carries still-open findings forward without re-posting them", async () => {
    const shard = "org:incremental-push";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF + ROUTES_DIFF, [H2]: FULL_INVOICE_H2 + ROUTES_DIFF + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX } },
    };
    let round = 1;
    const { github, llm } = await setup(shard, repo, () =>
      // Round 2 re-raises the round-1 finding (the model sees invoice.ts again) and finds one new issue.
      round === 1 ? submit([ROUNDING], "Adds tax to invoices.") : submit([ROUNDING, RATE_BUMP], "Raises the tax rate."),
    );

    // Round 1: full PR diff.
    const first = await push(shard, H1, "opened");
    const r1 = await waitForReview(shard, first.reviewId);
    expect(r1.review).toMatchObject({ status: "completed", verdict: "request_changes", findingsPosted: 1, diffMode: "full" });
    expect(github.reviewsFor(H1)).toHaveLength(1);
    expect(github.reviewsFor(H1)[0]!.comments.map((c) => c.path)).toEqual(["src/billing/invoice.ts"]);

    // Round 2: a normal push on top of H1.
    round = 2;
    repo.head = H2;
    const partsBefore = llm.parts().length;
    const second = await push(shard, H2, "synchronize");
    expect(second).toMatchObject({ status: "enqueued", superseded: 0, priorReviewId: first.reviewId });
    const r2 = await waitForReview(shard, second.reviewId);

    expect(r2.review).toMatchObject({
      status: "completed",
      diffMode: "incremental",
      priorReviewId: first.reviewId,
      priorHeadSha: H1,
      filesChanged: 2,
      verdict: "request_changes",
      findingsPosted: 1,
    });
    // Only the delta was reviewed. The full PR diff is read again for the merge gate and the comment positions.
    expect(github.compareCalls(`${H1}...${H2}`).map((c) => (c.accept.includes("diff") ? "diff" : "json"))).toEqual(["json", "diff"]);
    expect(github.prDiffFetches()).toHaveLength(2);
    expect(r2.parts.flatMap((p: any) => p.files).sort()).toEqual(["src/billing/invoice.ts", "src/billing/tax.ts"]);
    const round2Parts = llm.parts().slice(partsBefore);
    expect(round2Parts).toHaveLength(1);
    expect(round2Parts[0]!.user).toContain("RATE = 0.21");
    expect(round2Parts[0]!.user).not.toContain("decodeURIComponent(path)");

    // The repeat is not re-posted; the new finding is.
    const posted = github.reviewsFor(H2);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.comments.map((c) => c.path)).toEqual(["src/billing/tax.ts"]);
    expect(posted[0]!.event).toBe("REQUEST_CHANGES"); // the carried-forward high finding is still open
    const body = posted[0]!.body;
    expect(body).toContain("**Scope:** incremental");
    expect(body).toContain("### Carried-forward open findings from earlier rounds");
    expect(body).toContain("`src/billing/invoice.ts:5` — Tax is added to totals without rounding");
    expect(body).toContain("already posted in an earlier round not re-posted");
    expect(body).toContain("```mermaid\nflowchart LR");
    expect(body).toContain('n0["billing/invoice.ts +1/-1"]');
    expect(body).toContain("n0 --> n1"); // invoice.ts imports tax.ts

    const repeat = r2.findings.find((f: any) => f.title === ROUNDING.title);
    expect(repeat).toMatchObject({ status: "dismissed" });
    expect(repeat.groupKey).toBe(`repeat:${r1.findings.find((f: any) => f.status === "posted")._id}`);
    expect(r2.findings.find((f: any) => f.title === RATE_BUMP.title)).toMatchObject({ status: "posted" });

    const trace = await r2Json(r2.review.r2TraceKey);
    expect(trace.diagnostics.incremental).toEqual({ fromSha: H1, toSha: H2 });
    expect(trace.diagnostics.incrementalFallback).toBeUndefined();
    expect(trace.prepare.diffSource).toBe("incremental");
    expect(trace.prepare.imports).toEqual({ "src/billing/invoice.ts": ["src/billing/tax.ts"] });
  });

  it("requests changes when a later round rates an open finding higher, and keeps that severity", async () => {
    const shard = "org:raised-severity";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX } },
    };
    const { github } = await setup(shard, repo, () => submit([{ ...ROUNDING, severity: repo.head === H1 ? "medium" : "high" }]));

    const first = await push(shard, H1, "opened");
    const r1 = await waitForReview(shard, first.reviewId);
    expect(r1.review).toMatchObject({ verdict: "comment", findingsPosted: 1 });
    expect(r1.findings[0]).toMatchObject({ severity: "medium", status: "posted" });

    repo.head = H2;
    const r2 = await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(r2.review).toMatchObject({ verdict: "request_changes", findingsPosted: 0 });
    expect(github.reviewsFor(H2)[0]).toMatchObject({ event: "REQUEST_CHANGES", comments: [] });
    expect((await ok("query", "reviews:get", { reviewId: first.reviewId }, shard)).findings[0]).toMatchObject({ severity: "high", status: "posted" });
  });

  it("runs the fix-regression pass on an incremental round with the earlier findings and their replies", async () => {
    const shard = "org:fix-regression";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF + ROUTES_DIFF, [H2]: FULL_INVOICE_H2 + ROUTES_DIFF + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX } },
    };
    let round = 1;
    const { llm } = await setup(shard, repo, (call) =>
      round === 1 ? submit([ROUNDING]) : call.user.includes("<earlier_findings>") ? submit([RATE_BUMP]) : submit([]),
    );
    setReviewRuntime({ ...getReviewRuntime(), generation: { ...SINGLE_PASS, fixRegressionPass: true } });

    const first = await push(shard, H1, "opened");
    await waitForReview(shard, first.reviewId);
    // Round 1 is a full review: no earlier findings, so no fix-regression pass.
    expect(llm.parts().some((c) => c.user.includes("<earlier_findings>"))).toBe(false);

    round = 2;
    repo.head = H2;
    const partsBefore = llm.parts().length;
    const r2 = await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(r2.review).toMatchObject({ status: "completed", diffMode: "incremental" });
    const round2 = llm.parts().slice(partsBefore);
    expect(round2).toHaveLength(2);
    const fix = round2.find((c) => c.user.includes("<earlier_findings>"))!;
    expect(fix.user).toContain(`src/billing/invoice.ts:5 (high, posted) ${ROUNDING.title}`);
    expect(fix.user).toContain("fix regression: did the latest commits break something?");
    expect(round2.find((c) => c !== fix)!.user).not.toContain(ROUNDING.title);
    expect(r2.findings.find((f: any) => f.title === RATE_BUMP.title)).toMatchObject({ status: "posted" });
    const trace = await r2Json(r2.review.r2TraceKey);
    expect(trace.parts[0].outcome.passes.map((p: any) => p.pass)).toEqual(["logic", "fix_regression"]);
  });

  it("rejects a clean entry from the wrong revision even with identical review content", async () => {
    const shard = "org:wrong-cache-head";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: INVOICE_DIFF, [H3]: INVOICE_DIFF },
      compares: { [`${H2}...${H3}`]: { status: "diverged" } } };
    const { llm } = await setup(shard, repo, () => submit([]));
    const cleanKey = (id: string) => `traces/wrong-cache-head/${id}/clean/0.json`;
    const first = await push(shard, H1, "opened");
    await waitForReview(shard, first.reviewId);
    repo.head = H2;
    const second = await push(shard, H2, "opened");
    await waitForReview(shard, second.reviewId);
    const stale = await r2Json(cleanKey(first.reviewId));
    expect(await r2Json(cleanKey(second.reviewId))).not.toBe(stale);
    await env.EMBER_FILES.put(cleanKey(second.reviewId), JSON.stringify(stale));
    repo.head = H3;
    const last = await waitForReview(shard, (await push(shard, H3, "synchronize")).reviewId);
    expect(last.review.priorHeadSha).toBe(H2);
    expect(llm.parts()).toHaveLength(3);
  });

  it("reviews the full PR diff on a push when the review profile turns incremental off", async () => {
    const shard = "org:incremental-off";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX } },
    };
    const { repoId, github } = await setup(shard, repo, () => submit([]));
    await ok("mutation", "profiles:setRepoProfile", { repoId, values: { incremental: false, "models.review.model": MODEL, "budget.time_seconds": 60 } }, shard);

    const first = await push(shard, H1, "opened");
    expect((await waitForReview(shard, first.reviewId)).review).toMatchObject({ status: "completed", diffMode: "full" });
    repo.head = H2;
    const second = await push(shard, H2, "synchronize");
    expect(second).toMatchObject({ status: "enqueued", priorReviewId: first.reviewId });
    const r2 = await waitForReview(shard, second.reviewId);
    expect(r2.review).toMatchObject({ status: "completed", diffMode: "full", priorHeadSha: H1 });
    // No ancestry check, no delta: the whole PR diff again.
    expect(github.compareCalls(`${H1}...${H2}`)).toEqual([]);
    expect(github.prDiffFetches()).toHaveLength(2);
    expect(r2.parts.flatMap((p: any) => p.files).sort()).toEqual(["src/billing/invoice.ts", "src/billing/tax.ts"]);
    expect(github.reviewsFor(H2)[0]!.body).toContain("profile: balanced (default) · max 15 inline · floor medium · nits summary · incremental off");
    const trace = await r2Json(r2.review.r2TraceKey);
    expect(trace.prepare.profile.sources.incremental).toBe("repo");
  });

  it("stays incremental when the base branch was merged in, leaving its commits out", async () => {
    const shard = "org:incremental-base-merged";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 },
      compares: {
        // The author's commit and the merge, which brought the base branch's change of tax.ts along.
        [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX },
        [`${BASE_SHA}...${NEW_BASE}`]: { status: "ahead", diff: DELTA_TAX },
        [`${NEW_BASE}...${H2}`]: { status: "ahead", diff: FULL_INVOICE_H2 },
      },
    };
    const { github, llm } = await setup(shard, repo, () => submit([]));
    const first = await push(shard, H1, "opened");
    await waitForReview(shard, first.reviewId);

    repo.head = H2;
    const before = llm.parts().length;
    const second = await push(shard, H2, "synchronize", NEW_BASE);
    expect(second).toMatchObject({ status: "enqueued", priorReviewId: first.reviewId });
    const r2 = await waitForReview(shard, second.reviewId);
    expect(r2.review).toMatchObject({ status: "completed", verdict: "approve", diffMode: "incremental", filesChanged: 1 });
    expect(r2.parts.flatMap((p: any) => p.files)).toEqual(["src/billing/invoice.ts"]);
    expect(llm.parts().slice(before).map((c) => c.user).join()).not.toContain("+export const RATE = 0.21");
    expect(github.prDiffFetches()).toHaveLength(1);
  });

  it("reviews the full PR diff when the new base does not continue the reviewed one", async () => {
    const shard = "org:incremental-base-changed";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 },
      compares: {
        [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE },
        [`${BASE_SHA}...${NEW_BASE}`]: { status: "diverged", diff: "" },
      },
    };
    const { github } = await setup(shard, repo, () => submit([]));
    await waitForReview(shard, (await push(shard, H1, "opened")).reviewId);
    repo.head = H2;
    const r2 = await waitForReview(shard, (await push(shard, H2, "synchronize", NEW_BASE)).reviewId);
    expect(r2.review).toMatchObject({ status: "completed", diffMode: "full" });
    expect((await r2Json(r2.review.r2TraceKey)).diagnostics.incrementalFallback).toBe("base_changed");
    expect(github.reviewsFor(H2)[0]!.body).toContain("no longer continues the one last reviewed");
  });

  it("builds on the last complete round when the latest one was cut short", async () => {
    const shard = "org:incremental-after-partial";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2, [H3]: FULL_INVOICE_H2 + DELTA_TAX },
      compares: {
        [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE },
        [`${H1}...${H3}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX },
      },
    };
    const { llm } = await setup(shard, repo, () => submit([]));
    const first = await push(shard, H1, "opened");
    await waitForReview(shard, first.reviewId);

    // The plan runs out of quota: the second round covers nothing.
    const runtime = getReviewRuntime();
    setReviewRuntime({ ...runtime, llmFetch: async () => new Response(JSON.stringify({ error: { code: "bad", message: "model unavailable" } }), { status: 400 }) });
    repo.head = H2;
    const cut = await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(cut.review.verdict).toBe("partial");

    setReviewRuntime({ ...runtime, llmFetch: llm.fetch });
    repo.head = H3;
    const third = await push(shard, H3, "synchronize");
    expect(third).toMatchObject({ status: "enqueued", priorReviewId: first.reviewId });
    const r3 = await waitForReview(shard, third.reviewId);
    expect(r3.review).toMatchObject({ status: "completed", verdict: "approve", diffMode: "incremental", priorHeadSha: H1 });
    // What the cut-short round missed is in the comparison too.
    expect(r3.parts.flatMap((p: any) => p.files).sort()).toEqual(["src/billing/invoice.ts", "src/billing/tax.ts"]);
  });

  it("a force-push falls back cleanly to the full PR diff", async () => {
    const shard = "org:incremental-force";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF, [H3]: INVOICE_DIFF + ROUTES_DIFF },
      compares: { [`${H1}...${H3}`]: { status: "diverged", diff: DELTA_TAX } },
    };
    const { github } = await setup(shard, repo, () => submit([]));

    const first = await push(shard, H1, "opened");
    expect((await waitForReview(shard, first.reviewId)).review).toMatchObject({ status: "completed", verdict: "approve" });

    repo.head = H3;
    const second = await push(shard, H3, "synchronize");
    expect(second).toMatchObject({ status: "enqueued", priorReviewId: first.reviewId });
    const r2 = await waitForReview(shard, second.reviewId);
    expect(r2.review).toMatchObject({ status: "completed", verdict: "approve", diffMode: "full", priorHeadSha: H1, filesChanged: 2 });

    // Ancestry was checked, the delta was never fetched, and the full PR diff was reviewed.
    expect(github.compareCalls(`${H1}...${H3}`).map((c) => (c.accept.includes("diff") ? "diff" : "json"))).toEqual(["json"]);
    expect(github.prDiffFetches()).toHaveLength(2);
    expect(r2.parts.flatMap((p: any) => p.files).sort()).toEqual(["src/api/routes.ts", "src/billing/invoice.ts"]);

    const trace = await r2Json(r2.review.r2TraceKey);
    expect(trace.diagnostics.incrementalFallback).toBe("force_push");
    expect(trace.diagnostics.incremental).toBeUndefined();
    expect(trace.prepare.diffSource).toBe("pull_request");
    expect(github.reviewsFor(H3)[0]!.body).toContain("full PR diff reviewed: the last reviewed commit is no longer an ancestor");

    // A vanished old head (404 on compare) is a force-push too.
    repo.head = H2;
    repo.prDiffs[H2] = INVOICE_DIFF;
    const third = await push(shard, H2, "synchronize");
    const r3 = await waitForReview(shard, third.reviewId);
    expect(r3.review).toMatchObject({ status: "completed", diffMode: "full", priorHeadSha: H3 });
    expect((await r2Json(r3.review.r2TraceKey)).diagnostics.incrementalFallback).toBe("force_push");
  });

  it("reviews the full PR diff after a round with a degraded part, and says why", async () => {
    const shard = "org:incremental-after-degraded";
    const repo: FakeRepo = {
      head: H1,
      prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 + ROUTES_DIFF + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX } },
    };
    // Round 1's only part submits unusable output, so it degrades to the fast call.
    const { github, llm } = await setup(shard, repo, () => (repo.head === H1 ? submit([{ title: "missing path" }]) : submit([])));

    const first = await push(shard, H1, "opened");
    expect((await waitForReview(shard, first.reviewId)).review).toMatchObject({ status: "completed" });
    expect(llm.calls.filter((c) => c.kind === "degraded")).toHaveLength(1);

    repo.head = H2;
    const second = await push(shard, H2, "synchronize");
    expect(second).toMatchObject({ status: "enqueued", priorReviewId: first.reviewId });
    const r2 = await waitForReview(shard, second.reviewId);
    expect(r2.review).toMatchObject({ status: "completed", diffMode: "full", priorHeadSha: H1 });
    // The delta was never fetched: the whole PR was reviewed again.
    expect(github.compareCalls(`${H1}...${H2}`)).toHaveLength(0);
    expect(github.prDiffFetches()).toHaveLength(2);

    const trace = await r2Json(r2.review.r2TraceKey);
    expect(trace.diagnostics.incrementalFallback).toBe("prior_incomplete");
    expect(trace.diagnostics.incrementalFallbackDetail).toBe("1 degraded part(s)");
    expect(github.reviewsFor(H2)[0]!.body).toContain("full PR diff reviewed: the previous round was incomplete (1 degraded part(s))");
  });

  it("reports one missing-head notice for two rechecks and keeps both findings open", async () => {
    const shard = "org:recheck-unavailable";
    const path = "src/billing/unavailable.ts";
    const original = INVOICE_DIFF.replaceAll(ROUNDING.path, path);
    const delta = [
      `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
      "@@ -2 +2 @@", '-import { computeTax } from "./tax";', '+import { roundedTax } from "./tax";',
      "@@ -5 +5 @@", "-  const total = amount + computeTax(amount);", "+  const total = amount + roundedTax(amount);", "",
    ].join("\n");
    const repo: FakeRepo = {
      head: H1, prDiffs: { [H1]: original, [H2]: original.replaceAll("computeTax", "roundedTax") },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: delta } },
    };
    const findings = [
      { ...ROUNDING, path },
      { ...ROUNDING, path, line: 2, title: "Missing export", body: "The module lacks computeTax.", evidence: 'import { computeTax } from "./tax";' },
    ];
    const { github } = await setup(shard, repo, () => submit(repo.head === H1 ? findings : []));
    const first = await push(shard, H1, "opened");
    await waitForReview(shard, first.reviewId);
    repo.head = H2;
    await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(github.reviewsFor(H2)[0]!.body.match(/head file was unavailable/g)).toHaveLength(1);
    const prior = await waitForReview(shard, first.reviewId);
    expect(prior.findings.map((f: { status: string }) => f.status)).toEqual(["posted", "posted"]);
  });

  it.each([5, 6])("resolves a carried issue only when the verifier points to an actual replacement (line %i)", async line => {
    const shard = "org:recheck-" + line;
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE } } };
    const currency = { ...ROUNDING, title: "Invoice lacks currency", body: "Consumers cannot display the amount.", line: 6, evidence: "return { id, total };", quote: undefined };
    const { llm } = await setup(shard, repo, () => submit(repo.head === H1 ? [currency] : []), line);
    const first = await push(shard, H1, "opened");
    await waitForReview(shard, first.reviewId);
    repo.head = H2;
    const next = await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(llm.calls.filter(c => c.user.includes("<reported_finding>"))).toHaveLength(1);
    expect(next.review.verdict).toBe(line === 6 ? "approve" : "request_changes");
    const prior = await waitForReview(shard, first.reviewId);
    expect(prior.findings[0].status).toBe(line === 6 ? "resolved" : "posted");
  });

  it.each([
    ["another defect on the same file", false],
    ["the same defect re-reported", true],
  ])("rechecks a carried range finding when this round drafts %s only if it is not a repeat", async (_label, repeat) => {
    const shard = "org:recheck-range-" + (repeat ? "repeat" : "other");
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE } } };
    const currency = { ...ROUNDING, title: "Invoice lacks currency", body: "Consumers cannot display the amount.", line: 5, endLine: 6, evidence: "return { id, total };", quote: undefined };
    const hardcoded = { ...ROUNDING, severity: "medium", category: "maintainability", title: "Currency code is hard-coded to EUR", body: "Every tenant is billed in euros.", line: 6, evidence: 'return { id, total, currency: "EUR" };', quote: undefined };
    const { llm } = await setup(shard, repo, () => submit(repo.head === H1 ? [currency] : [repeat ? { ...currency, line: 6, endLine: undefined } : hardcoded]), 6);
    const first = await push(shard, H1, "opened");
    await waitForReview(shard, first.reviewId);
    repo.head = H2;
    await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    const rechecks = llm.calls.filter(c => c.user.includes("<reported_finding>"));
    expect(rechecks).toHaveLength(repeat ? 0 : 1);
    if (!repeat) expect(rechecks[0]!.user).toContain("Posted on: src/billing/invoice.ts:5-6 (earlier revision)");
    const prior = await waitForReview(shard, first.reviewId);
    expect(prior.findings[0].status).toBe(repeat ? "posted" : "resolved");
  });

  it("reuses only the matching clean part after a force push, still publishing a new review", async () => {
    const shard = "org:rebase-clean";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H3]: INVOICE_DIFF, [H2]: INVOICE_DIFF },
      compares: { [`${H1}...${H3}`]: { status: "diverged" }, [`${H3}...${H2}`]: { status: "diverged" } } };
    const { github, llm } = await setup(shard, repo, () => submit([]));
    await waitForReview(shard, (await push(shard, H1, "opened")).reviewId);
    repo.head = H3;
    const latest = await waitForReview(shard, (await push(shard, H3, "synchronize")).reviewId);
    expect(latest.review.status).toBe("completed");
    expect(llm.calls.filter(c => c.kind === "part")).toHaveLength(1);
    expect(github.reviewsFor(H3)[0]?.body).toContain("clean part(s) reused");

    // A cache hit did not run the model, so the next rebase needs a fresh read.
    repo.head = H2;
    const third = await waitForReview(shard, (await push(shard, H2, "synchronize")).reviewId);
    expect(third.review).toMatchObject({ status: "completed", priorReviewId: latest.review._id, priorHeadSha: H3 });
    expect(llm.calls.filter(c => c.kind === "part")).toHaveLength(2);
    expect(github.reviewsFor(H2)[0]?.body).not.toContain("clean part(s) reused");
  });

  it("never reads through a degraded generation to an older matching cache key", async () => {
    const shard = "org:rebase-gap";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: ROUTES_DIFF, [H3]: INVOICE_DIFF }, compares: {} };
    const { llm } = await setup(shard, repo, () => repo.head === H2 ? submit([{ title: "missing path" }]) : submit([]));
    for (const head of [H1, H2, H3]) {
      repo.head = head;
      const r = await waitForReview(shard, (await push(shard, head, head === H1 ? "opened" : "synchronize")).reviewId);
      expect(r.review.status).toBe("completed");
    }
    expect(llm.calls.filter(c => c.kind === "degraded")).toHaveLength(1);
    expect(llm.parts()).toHaveLength(3);
  });

  it("a leaked credential is reported as a masked, proven critical finding even when the model finds nothing", async () => {
    const shard = "org:incremental-secret";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: SECRET_DIFF + ROUTES_DIFF }, compares: {} };
    const { github, llm } = await setup(shard, repo, () => submit([], "Adds configuration."));

    const first = await push(shard, H1, "opened");
    const r1 = await waitForReview(shard, first.reviewId);
    expect(llm.parts().length).toBeGreaterThan(0);
    expect(r1.review).toMatchObject({ status: "completed", verdict: "request_changes", findingsPosted: 1 });

    expect(r1.findings).toHaveLength(1);
    const secret = r1.findings[0];
    expect(secret).toMatchObject({
      path: "src/config.ts",
      line: 1,
      severity: "critical",
      category: "security",
      confidence: 0.99,
      critiqueGrade: "proven",
      status: "posted",
    });
    expect(secret.body).toContain("`ghp_****...****`");

    // Never graded by the model, never echoed raw anywhere: rows, GitHub payloads, R2 traces.
    expect(llm.calls.filter((c) => c.kind === "critique")).toEqual([]);
    expect(JSON.stringify(r1)).not.toContain(LEAKED);
    expect(JSON.stringify(github.calls.map((c) => c.body))).not.toContain(LEAKED);
    const review = github.reviewsFor(H1)[0]!;
    expect(review.event).toBe("REQUEST_CHANGES");
    expect(review.comments).toHaveLength(1);
    expect(review.comments[0]).toMatchObject({ path: "src/config.ts", line: 1 });
    expect(review.comments[0]!.body).toMatch(/^🛑 \*\*Hard-coded/);
    expect(review.comments[0]!.body).toContain("<sub>Critical ·");
    expect(review.comments[0]!.body).toContain("verified");
    const trace = await r2Json(r1.review.r2TraceKey);
    expect(trace.diagnostics.secretsDetected).toBe(1);
    expect(JSON.stringify(trace)).not.toContain(LEAKED);
  });
});

/** `@prunae review-rest` at a head. */
const reviewRest = (shard: string, headSha: string, baseSha = BASE_SHA) => run("reviews:enqueueFromWebhook", {
  githubRepoId: GITHUB_REPO_ID, fullName: "acme/app", defaultBranch: "main", prNumber: PR,
  prTitle: "Invoices with tax", prAuthor: "octo", baseSha, headSha, trigger: "mention", rest: true,
}, shard);
const round = async (shard: string, headSha: string, trigger: "opened" | "synchronize" = "synchronize", baseSha = BASE_SHA) =>
  waitForReview(shard, (await push(shard, headSha, trigger, baseSha)).reviewId);
const reviewOf = (shard: string, reviewId: string) => ok("query", "reviews:get", { reviewId }, shard);
type FakeGitHub = ReturnType<typeof fakeGitHub>;
/** Final conclusions and titles of the `prunae/review` checks, in order. */
const checkUpdates = (github: FakeGitHub) => github.calls.filter((c) => c.path.includes("/check-runs/") && c.method === "PATCH")
  .map((c) => ({ conclusion: c.body.conclusion, title: c.body.output.title }));
/** `prunae/checks` conclusion per head. */
const gateRuns = (github: FakeGitHub) => github.calls.filter((c) => c.path.endsWith("/check-runs") && c.body?.name === "prunae/checks")
  .map((c) => [c.body.head_sha, c.body.conclusion]);

const DELTA_LOCK = "diff --git a/bun.lock b/bun.lock\n--- a/bun.lock\n+++ b/bun.lock\n@@ -1 +1 @@\n-a\n+b\n";
const CURRENCY = {
  ...ROUNDING, line: 6, title: "Currency is hard-coded", body: "All tenants are billed in euros.",
  evidence: 'return { id, total, currency: "EUR" };', quote: '  return { id, total, currency: "EUR" };',
};

describe("state across rounds", () => {
  it.each(["source", "dependency", "excluded"])("gates the whole pull request after a push of %s changes only", async (kind) => {
    const shard = "org:gate-" + kind;
    const pkg = (added: string, context = "") => `diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1,4 +1,5 @@\n {\n   "dependencies": {\n${context}+    "${added}": "1.0.0",\n     "zod": "3.0.0"\n   }\n`;
    const delta = kind === "source" ? DELTA_TAX : kind === "excluded" ? DELTA_LOCK : pkg("goodlib", '     "badlib": "1.0.0",\n');
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF + pkg("badlib"), [H2]: INVOICE_DIFF + pkg("badlib") + (kind === "dependency" ? "" : delta) },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: delta } } };
    HEAD_FILES[".prunae.yaml"] = "checks:\n  - name: No unrounded totals\n    instructions: Round every total.\n    paths: [src/billing/invoice.ts]\n    blocking: true\n";
    try {
      const { github, llm } = await setup(shard, repo, () => submit([]));
      setReviewRuntime({
        ...getReviewRuntime(),
        llmFetch: async (url, init) => String(init.body).includes("pre-merge check evaluator")
          ? toolCall("submit_check_results", { results: [{ name: "No unrounded totals", passed: false, reason: "invoice.ts:5" }] }) : llm.fetch(url, init),
        osvFetch: async (url, init) => url.includes("/vulns/") ? json({ id: "GHSA-bad", summary: "bad", database_specific: { severity: "CRITICAL" } })
          : json({ results: JSON.parse(String(init.body)).queries.map((q: any) => q.package.name === "badlib" ? { vulns: [{ id: "GHSA-bad" }] } : {}) }),
      });
      // A base of its own: file snapshots are kept per commit.
      const base = "9".repeat(40);
      await round(shard, H1, "opened", base);
      repo.head = H2;
      const second = await round(shard, H2, "synchronize", base);
      expect(gateRuns(github)).toEqual([[H1, "failure"], [H2, "failure"]]);
      const [gate] = await ok("query", "checks:listByReview", { reviewId: second.review._id }, shard);
      expect(gate.reasons.join()).toMatch(/GHSA-bad.*No unrounded totals/);
    } finally {
      delete HEAD_FILES[".prunae.yaml"];
    }
  });

  it.each(["same", "moved"])("fails a check over a file GitHub left out of the diff on a follow-up round (%s base)", async (kind) => {
    const shard = "org:gate-left-out-" + kind;
    // Bases of their own: file snapshots are kept per commit.
    const from = (kind === "same" ? "8" : "7").repeat(40);
    const to = kind === "same" ? from : "6".repeat(40);
    const all = FULL_INVOICE_H2 + DELTA_TAX;
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 }, prManifests: { [H2]: all },
      compares: {
        [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE, manifestDiff: DELTA_INVOICE + DELTA_TAX },
        [`${from}...${to}`]: { status: "ahead", diff: "" },
        [`${to}...${H2}`]: { status: "ahead", diff: FULL_INVOICE_H2 },
      } };
    HEAD_FILES[".prunae.yaml"] = "checks:\n  - name: Tax rates\n    instructions: Rates come from the law.\n    paths: [src/billing/tax.ts]\n    blocking: true\n";
    try {
      const { github } = await setup(shard, repo, () => submit([]));
      await round(shard, H1, "opened", from);
      repo.head = H2;
      const second = await round(shard, H2, "synchronize", to);
      expect(second.review.diffMode).toBe("incremental");
      const [gate] = await ok("query", "checks:listByReview", { reviewId: second.review._id }, shard);
      expect(gate?.checks).toMatchObject([{ name: "Tax rates", outcome: "error", reason: expect.stringContaining("src/billing/tax.ts") }]);
      expect(gateRuns(github).at(-1)?.[0]).toBe(H2);
    } finally {
      delete HEAD_FILES[".prunae.yaml"];
    }
  });

  it("does not take the files of a newer push for files GitHub left out of the diff", async () => {
    const shard = "org:gate-newer-manifest";
    const base = "5".repeat(40);
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 }, prManifests: { [H2]: FULL_INVOICE_H2 + DELTA_TAX },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE }, [`${base}...${H2}`]: { status: "ahead", diff: FULL_INVOICE_H2 } } };
    HEAD_FILES[".prunae.yaml"] = "checks:\n  - name: Tax rates\n    instructions: Rates come from the law.\n    paths: [src/billing/tax.ts]\n    blocking: true\n";
    try {
      await setup(shard, repo, () => submit([]));
      setReviewRuntime({ ...getReviewRuntime(), sleep: async () => undefined });
      await round(shard, H1, "opened", base);
      repo.head = H2;
      repo.headReads = Array.from({ length: 20 }, () => H3);
      const second = await round(shard, H2, "synchronize", base);
      expect(second.review.diffMode).toBe("incremental");
      const runs = await ok("query", "checks:listByReview", { reviewId: second.review._id }, shard);
      expect(runs.flatMap((r: any) => r.checks)).toEqual([]);
    } finally {
      delete HEAD_FILES[".prunae.yaml"];
    }
  });

  it("evaluates no merge gate, and approves nothing, when the full PR diff cannot be read", async () => {
    const shard = "org:gate-no-diff";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 }, compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE } } };
    const { github } = await setup(shard, repo, () => submit([]));
    await round(shard, H1, "opened");
    repo.head = H2;
    const runtime = getReviewRuntime();
    setReviewRuntime({ ...runtime, github: async (request) => Object.assign(await runtime.github!(request), {
      getPullRequestDiff: async () => { throw new Error("GitHub is down"); }, approvalState: async () => "ready" }) });
    const second = await round(shard, H2);
    expect(second.review).toMatchObject({ status: "completed", verdict: "approve", diffMode: "incremental" });
    const [gate] = await ok("query", "checks:listByReview", { reviewId: second.review._id }, shard);
    expect(gate).toMatchObject({ status: "failed", error: "the pull request's full diff is unavailable" });
    expect(github.reviewsFor(H2)[0]!.event).toBe("COMMENT");
  });

  it("keeps a blocking finding on the check after a push of excluded files, and stays incremental", async () => {
    const shard = "org:excluded-push";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: INVOICE_DIFF + DELTA_LOCK, [H3]: FULL_INVOICE_H2 + DELTA_LOCK },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_LOCK }, [`${H2}...${H3}`]: { status: "ahead", diff: DELTA_INVOICE } } };
    const { github } = await setup(shard, repo, () => submit(repo.head === H1 ? [ROUNDING] : []));
    await round(shard, H1, "opened");
    repo.head = H2;
    const second = await round(shard, H2);
    expect(second.review.verdict).toBe("request_changes");
    expect(checkUpdates(github).at(-1)).toEqual({ conclusion: "failure", title: "Changes requested · 1 still open from earlier rounds" });
    repo.head = H3;
    const third = await round(shard, H3);
    expect(third.review).toMatchObject({ diffMode: "incremental", priorReviewId: second.review._id });
  });

  it.each([["low", 1], ["medium", 0]] as const)("with only a %s finding left, withdraws the request for changes %i time(s)", async (severity, times) => {
    const shard = `org:withdraw-${severity}`;
    const { github } = await setup(shard, { head: H1, prDiffs: { [H1]: INVOICE_DIFF }, compares: {} }, () => submit([{ ...ROUNDING, severity }]));
    const runtime = getReviewRuntime();
    const withdrawn: unknown[][] = [];
    setReviewRuntime({ ...runtime, github: async (request) => Object.assign(await runtime.github!(request), {
      // GitHub may refuse it (a protected branch can restrict who dismisses): the review still completes.
      withdrawChangeRequests: async (...args: unknown[]) => { withdrawn.push(args); throw new Error("refused"); } }) });
    const { review } = await round(shard, H1, "opened");
    expect(review).toMatchObject({ status: "completed", verdict: "comment" });
    expect(github.reviewsFor(H1).map((r) => r.event)).toEqual(["COMMENT"]);
    expect(withdrawn.map((args) => args.slice(0, 4))).toEqual(Array.from({ length: times }, () => ["acme", "app", PR, H1]));
  });

  it("builds on the round before one that had no eligible file", async () => {
    const shard = "org:empty-round";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: INVOICE_DIFF + DELTA_LOCK, [H3]: FULL_INVOICE_H2 + DELTA_LOCK },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_LOCK }, [`${H1}...${H3}`]: { status: "ahead", diff: DELTA_LOCK + DELTA_INVOICE } } };
    const { github } = await setup(shard, repo, () => submit([]));
    const first = await round(shard, H1, "opened");
    repo.head = H2;
    await round(shard, H2);
    await waitFor(async () => checkUpdates(github), (list) => list.length === 2);
    expect(checkUpdates(github)[1]).toEqual({ conclusion: "neutral", title: "No eligible files" });
    repo.head = H3;
    const third = await round(shard, H3);
    expect(third.review).toMatchObject({ diffMode: "incremental", priorReviewId: first.review._id });
  });

  it("keeps what needs a human look when review-rest reads the remaining files", async () => {
    const shard = "org:rest-human-look";
    verdictOf = () => toolCall("submit_verdict", { verdict: "undetermined", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: [], reason: "Cannot tell." });
    const compare = { status: "ahead" as const, diff: DELTA_INVOICE, manifestDiff: DELTA_INVOICE + DELTA_TAX };
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 + DELTA_TAX }, compares: { [`${H1}...${H2}`]: compare } };
    const { github } = await setup(shard, repo, (call) => submit(repo.head === H2 && call.user.includes("+  return { id, total, currency") ? [CURRENCY] : []));
    await round(shard, H1, "opened");
    repo.head = H2;
    expect((await round(shard, H2)).review.verdict).toBe("partial");
    compare.diff = compare.manifestDiff;
    const rest = await waitForReview(shard, (await reviewRest(shard, H2)).reviewId);
    expect(rest.parts.flatMap((p: any) => p.files)).toEqual(["src/billing/tax.ts"]);
    expect(rest.review.verdict).toBe("partial");
    const body = github.reviewsFor(H2)[1]!.body;
    expect(body).toContain("### Needs a human look");
    expect(body).toContain(CURRENCY.title);
    // Nothing is left to resume: the next one reads every file again and judges the draft afresh.
    verdictOf = confirmed;
    const fresh = await waitForReview(shard, (await reviewRest(shard, H2)).reviewId);
    expect(fresh.parts.flatMap((p: any) => p.files).sort()).toEqual(["src/billing/invoice.ts", "src/billing/tax.ts"]);
    expect(github.reviewsFor(H2)[2]!.body).not.toContain("### Needs a human look");
    expect(fresh.review.verdict).toBe("request_changes");
  });

  it("leaves the base branch's hunks out when review-rest resumes a round after a base merge", async () => {
    const shard = "org:rest-base-merge";
    const both = DELTA_INVOICE.replace("@@ -4,4", '@@ -1 +1 @@\n-import { log } from "./logger";\n+import { log } from "./log";\n@@ -4,4');
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 }, compares: {
      [`${H1}...${H2}`]: { status: "ahead", diff: both + DELTA_TAX }, [`${BASE_SHA}...${NEW_BASE}`]: { status: "ahead", diff: DELTA_TAX },
      [`${NEW_BASE}...${H2}`]: { status: "ahead", diff: FULL_INVOICE_H2 } } };
    const { llm } = await setup(shard, repo, () => submit([]));
    await round(shard, H1, "opened");
    const runtime = getReviewRuntime();
    setReviewRuntime({ ...runtime, llmFetch: async () => json({ error: { code: "bad", message: "model unavailable" } }, 400) });
    repo.head = H2;
    expect((await round(shard, H2, "synchronize", NEW_BASE)).review).toMatchObject({ verdict: "partial", filesChanged: 1 });
    setReviewRuntime(runtime);
    const before = llm.parts().length;
    const rest = await waitForReview(shard, (await reviewRest(shard, H2, NEW_BASE)).reviewId);
    expect(rest.review).toMatchObject({ verdict: "approve", diffMode: "incremental", filesChanged: 1 });
    expect(llm.parts().slice(before).map((c) => c.user).join()).not.toContain("./logger");
  });

  it("keeps the inline comments when another finding sits on a line put back as in the base", async () => {
    const shard = "org:reverted-line";
    const taxAtH1 = DELTA_TAX.replace("-export const RATE = 0.2;", "-export const RATE = 0.21;").replace("+export const RATE = 0.21;", "+export const RATE = 0.2;");
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF + taxAtH1, [H2]: FULL_INVOICE_H2 },
      compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX } } };
    const { github } = await setup(shard, repo, () => submit(repo.head === H1 ? [] : [CURRENCY, RATE_BUMP]));
    await round(shard, H1, "opened");
    repo.head = H2;
    await round(shard, H2);
    const [review, ...more] = github.reviewsFor(H2);
    expect(more).toEqual([]);
    expect(review!.event).toBe("REQUEST_CHANGES");
    expect(review!.comments.map((c) => [c.path, c.line])).toEqual([["src/billing/invoice.ts", 6]]);
    expect(review!.body).toContain(RATE_BUMP.title);
  });

  it.each(["deleted", "renamed"])("treats an earlier finding on a file that was then %s accordingly", async (change) => {
    const shard = "org:finding-" + change;
    const [path, moved] = ["src/api/old.ts", "src/api/new.ts"];
    const body = "export const a = 1;\nexport const b = 2;\n";
    const add = (p: string) => `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,2 @@\n+export const a = 1;\n+export const b = 2;\n`;
    const gone = change === "deleted"
      ? `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-export const a = 1;\n-export const b = 2;\n`
      : `diff --git a/${path} b/${moved}\nsimilarity index 50%\nrename from ${path}\nrename to ${moved}\n--- a/${path}\n+++ b/${moved}\n@@ -1,2 +1,2 @@\n-export const a = 1;\n+export const a = 3;\n export const b = 2;\n`;
    const after = change === "deleted" ? INVOICE_DIFF : INVOICE_DIFF + add(moved);
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF + add(path), [H2]: after, [H3]: after + DELTA_TAX }, compares: {
      [`${H1}...${H2}`]: { status: "ahead", diff: gone }, [`${H2}...${H3}`]: { status: "ahead", diff: DELTA_TAX } } };
    const bug = { ...ROUNDING, path, line: 2, title: "Constant b is wrong", body: "b must be three.", evidence: "export const b = 2;", quote: "export const b = 2;" };
    HEAD_FILES[path] = body;
    try {
      const { github } = await setup(shard, repo, () => submit(repo.head === H1 ? [bug] : []));
      const resolved: string[] = [];
      const runtime = getReviewRuntime();
      setReviewRuntime({ ...runtime, github: async (request) => Object.assign(await runtime.github!(request), {
        listReviewThreads: async () => [{ id: "T1", isResolved: false, comments: [{ databaseId: 70000 }] }],
        resolveReviewThread: async (id: string) => { resolved.push(id); },
      }) });
      const first = await round(shard, H1, "opened");
      expect(first.findings[0]).toMatchObject({ status: "posted", githubCommentId: 70000 });
      delete HEAD_FILES[path];
      if (change === "renamed") HEAD_FILES[moved] = body.replace("a = 1", "a = 3");
      repo.head = H2;
      const second = await round(shard, H2);
      repo.head = H3;
      const third = await round(shard, H3);
      const deleted = change === "deleted";
      expect([second, third].map((r) => r.review.verdict)).toEqual(Array(2).fill(deleted ? "approve" : "request_changes"));
      expect((await reviewOf(shard, first.review._id)).findings[0].status).toBe(deleted ? "resolved" : "posted");
      expect(resolved).toEqual(deleted ? ["T1"] : []);
      expect(github.reviewsFor(H2)[0]!.body.includes("1 earlier finding(s) closed: their file was deleted")).toBe(deleted);
      if (deleted) expect(await run("gates:canStillApprove", { reviewId: third.review._id }, shard)).toBe(true);
    } finally {
      delete HEAD_FILES[path];
      delete HEAD_FILES[moved];
    }
  });

  it("turns the check green once every thread is resolved, whatever an old summary note says", async () => {
    const shard = "org:old-note";
    const repo: FakeRepo = { head: H1, prDiffs: { [H1]: INVOICE_DIFF, [H2]: FULL_INVOICE_H2 + DELTA_TAX }, compares: { [`${H1}...${H2}`]: { status: "ahead", diff: DELTA_INVOICE + DELTA_TAX } } };
    const { github } = await setup(shard, repo, () => submit(repo.head === H1 ? [{ ...ROUNDING, severity: "low" }] : [RATE_BUMP]));
    const first = await round(shard, H1, "opened");
    expect(first.findings[0]).toMatchObject({ status: "posted", publication: "summary" });
    // The note of the latest round itself still counts.
    expect(await run("gates:openFindings", { reviewId: first.review._id }, shard)).toBe(1);
    repo.head = H2;
    const second = await round(shard, H2);
    const threaded = second.findings.find((f: any) => f.status === "posted");
    await run("findings:syncThreadResolution", { githubRepoId: GITHUB_REPO_ID, prNumber: PR, commentIds: [threaded.githubCommentId], resolved: true }, shard);
    await waitFor(async () => checkUpdates(github), (list) => list.length === 3);
    expect(checkUpdates(github)[2]).toEqual({ conclusion: "success", title: "Every finding resolved on GitHub" });
  });
});

describe("pushes whose webhook arrives late", () => {
  /** The review of H3 is running when a push of H2 arrives. */
  async function lateWebhook(shard: string, compares: FakeRepo["compares"] = {}) {
    const repo: FakeRepo = { head: H3, prDiffs: { [H2]: INVOICE_DIFF, [H3]: FULL_INVOICE_H2 }, compares };
    const waits: number[] = [];
    const { github, repoId } = await setup(shard, repo, async () => {
      await delay(1_500);
      return submit([]);
    });
    setReviewRuntime({ ...getReviewRuntime(), sleep: async (ms) => { waits.push(ms); } });
    const newest = await push(shard, H3, "synchronize");
    await waitFor(() => reviewOf(shard, newest.reviewId), (v) => v.review.status === "reviewing");
    return { repo, github, waits, newest, rounds: () => ok("query", "reviews:listByRepo", { repoId }, shard) };
  }

  it("ignores an older push and lets the review of the current head finish", async () => {
    const shard = "org:late-push";
    const { github, waits, newest, rounds } = await lateWebhook(shard, { [`${BASE_SHA}...${H2}`]: { status: "ahead", diff: INVOICE_DIFF } });
    await push(shard, H2, "synchronize");
    expect((await waitForReview(shard, newest.reviewId)).review).toMatchObject({ status: "completed", verdict: "approve" });
    // The late one leaves nothing behind that could pass for the latest review.
    expect((await rounds()).map((r: any) => r._id)).toEqual([newest.reviewId]);
    expect(waits).toEqual([2_000, 5_000]);
    expect(github.reviewsFor(H2)).toEqual([]);
    expect(github.reviewsFor(H3)).toHaveLength(1);
  });

  it.each([
    ["GitHub still answers with the head a force-push replaced", [H3, H3], 2],
    ["GitHub cannot be asked again", [H3, null], 1],
  ] as const)("reviews the push when %s", async (_label, headReads, waited) => {
    const shard = "org:late-doubt-" + waited;
    const { repo, github, waits, newest } = await lateWebhook(shard, { [`${BASE_SHA}...${H2}`]: { status: "ahead", diff: INVOICE_DIFF } });
    // Force-pushed back to the older commit.
    repo.head = H2;
    repo.headReads = [...headReads];
    const back = await push(shard, H2, "synchronize");
    const done = await waitForReview(shard, back.reviewId);
    expect(done.review.status).toBe("completed");
    expect(waits).toHaveLength(waited);
    expect((await reviewOf(shard, newest.reviewId)).review).toMatchObject({ status: "canceled", supersededBy: back.reviewId });
    expect(github.reviewsFor(H2)).toHaveLength(1);
  });
});

describe("restrictDelta", () => {
  const file = (path: string, ...hunks: string[][]) =>
    [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, ...hunks.flat(), ""].join("\n");
  const mine = ["@@ -10,3 +10,3 @@", " ctx", "-old", "+mine", " ctx"];
  const theirs = ["@@ -40,3 +40,4 @@", " ctx", "+theirs", " ctx", " ctx"];
  const removal = ["@@ -80,3 +81,2 @@", " ctx", "-gone", " ctx"];

  it("keeps only the hunks and files the pull request itself changes", () => {
    const own = file("a.ts", ["@@ -9,4 +9,4 @@", " x", " ctx", "-older", "+mine", " ctx"], ["@@ -70,3 +81,2 @@", " ctx", "-gone", " ctx"]);
    expect(restrictDelta(file("a.ts", mine, theirs, removal) + file("base-only.ts", theirs), own)).toBe(file("a.ts", mine, removal));
  });

  it("drops a file whose every hunk came from the base branch", () => {
    expect(restrictDelta(file("a.ts", theirs), file("a.ts", mine))).toBe("");
  });

  it("keeps changes without hunks, such as a rename", () => {
    const rename = "diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\nrename to b.ts\n";
    expect(restrictDelta(rename, rename)).toBe(rename);
  });

  it("keeps the deletion of a file the base branch had renamed, and drops the base branch's own deletions", () => {
    const deleted = (path: string) => `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n`;
    expect(restrictDelta(deleted("old.ts"), deleted("new.ts"))).toBe(deleted("old.ts"));
    expect(restrictDelta(deleted("mine.ts") + deleted("base.ts"), deleted("mine.ts"))).toBe(deleted("mine.ts"));
  });
});
