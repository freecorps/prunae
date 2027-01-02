import { manifest } from "./manifest.ts";
import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { GitHubClient } from "../src/github/client.ts";
import { signGitHubPayload } from "../src/github/signature.ts";
import { VERIFY_SYSTEM_PROMPT } from "../src/review/critique.ts";
import { PART_SYSTEM_PROMPT, SECURITY_PASS_PROMPT, SYSTEM_PASS_PROMPT } from "../src/review/prompts.ts";
import { parseSubmitReview, SUBMIT_REVIEW_TOOL } from "../src/review/tools.ts";
import { setReviewRuntime, type ReviewGitHub } from "../src/review/runtime.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const WEBHOOK_SECRET = "whsec_test_prunae";
const userOf = (shard: string) => ({
  authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});
const LLM_HOST = "https://llm.test/v1";
const MODEL = "deepseek-v4.1-flash";
const GH_TOKEN = "ghs_evidencegatestoken0123456789";
const HEAD = "c1c2c3d4e5f60718293a4b5c6d7e8f9012345678";
const BASE_SHA = "2f1e2d3c4b5a69788796a5b4c3d2e1f001234567";
const PR = 31;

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

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForReview(shard: string, reviewId: string): Promise<any> {
  return waitFor(
    () => ok("query", "reviews:get", { reviewId }, shard),
    (value) => ["completed", "failed", "canceled"].includes(value.review.status),
    18_000,
  );
}

let deliverySeq = 0;
async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const res = await SELF.fetch(`${BASE}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": `gates-${Date.now()}-${++deliverySeq}`,
      "x-hub-signature-256": await signGitHubPayload(WEBHOOK_SECRET, body),
    },
    body,
  });
  return { status: res.status, body: (await res.json()) as any };
}

// ---------------------------------------------------------------------------------------------------------------
// Repository, PR and fakes
// ---------------------------------------------------------------------------------------------------------------

const HEAD_FILES: Record<string, string> = {
  "src/billing/invoice.ts": [
    'import { log } from "./log";', // 1
    'import { computeTax } from "./tax";', // 2
    "", // 3
    "export function createInvoice(id: string, amount: number) {", // 4
    "  const total = amount + computeTax(amount);", // 5
    "  return { id, total };", // 6
    "}", // 7
    "",
  ].join("\n"),
  "src/billing/tax.ts": ["export const RATE = 0.2;", "", "export function computeTax(amount: number): number {", "  return amount * RATE;", "}", ""].join("\n"),
  "src/billing/log.ts": "export function log(message: string) {\n  console.log(message);\n}\n",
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

function utf8Base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fakeGitHub() {
  const posted: { body: string; comments: { path: string; line?: number; body: string }[] }[] = [];
  let comments: { path: string; body: string }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as any) : null;
    const headers = new Headers(init.headers);
    const path = url.pathname.replace(/^\/repos\/acme\/ledger/, "");
    if (path.endsWith("/files")) return json(manifest(INVOICE_DIFF));
    if (path === `/pulls/${PR}`) {
      if ((headers.get("accept") ?? "").includes("diff")) return new Response(INVOICE_DIFF, { status: 200 });
      return json({
        id: 1, node_id: "PR_1", number: PR, title: "Add tax", body: "", state: "open", draft: false, merged: false, merged_at: null,
        html_url: `https://github.com/acme/ledger/pull/${PR}`, user: { login: "octo", type: "User" },
        base: { ref: "main", sha: BASE_SHA, repo: { full_name: "acme/ledger" } },
        head: { ref: "feat/tax", sha: HEAD, repo: { full_name: "acme/ledger" } },
        labels: [], additions: 2, deletions: 1, changed_files: 1, commits: 1, created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-02T00:00:00Z",
      });
    }
    if (path.startsWith("/contents/")) {
      const file = decodeURIComponent(path.slice("/contents/".length));
      const text = url.searchParams.get("ref") === HEAD ? HEAD_FILES[file] : undefined;
      if (text === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", path: file, sha: `blob-${file}`, size: text.length, encoding: "base64", content: utf8Base64(text) });
    }
    if (path.startsWith("/git/trees/")) {
      const sha = path.slice("/git/trees/".length);
      const files = sha === HEAD ? HEAD_FILES : {};
      return json({ sha, truncated: false, tree: Object.entries(files).map(([p, t]) => ({ path: p, mode: "100644", type: "blob", sha: `blob-${p}`, size: t.length })) });
    }
    if (path === `/pulls/${PR}/reviews` && method === "POST") {
      comments = body.comments ?? [];
      posted.push({ body: body.body, comments });
      return json({ id: 888, node_id: "PRR_1", state: "COMMENTED", body: body.body, commit_id: HEAD, html_url: "https://github.com/x", submitted_at: "2026-12-02T00:00:00Z" });
    }
    if (path === `/pulls/${PR}/reviews/888/comments`) {
      return json(comments.map((c, i) => ({ id: 8001 + i, node_id: `C_${i}`, body: c.body, path: c.path, in_reply_to_id: null, user: { login: "prunae[bot]", type: "Bot" }, html_url: "https://github.com/x", created_at: "2026-12-02T00:00:00Z" })));
    }
    if (path === "/check-runs" && method === "POST") {
      return json({ id: 9301, name: "prunae/review", head_sha: HEAD, status: "in_progress", conclusion: null, html_url: null, details_url: null }, 201);
    }
    if (path === "/check-runs/9301" && method === "PATCH") {
      return json({ id: 9301, name: "prunae/review", head_sha: HEAD, status: "completed", conclusion: body.conclusion ?? null, html_url: null, details_url: null });
    }
    return json({ message: `unexpected ${method} ${url.pathname}` }, 404);
  };
  return { fetch, posted };
}

const USAGE = { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };

function toolCalls(calls: { name: string; args: unknown }[]): Response {
  const chunks = [
    {
      id: "c1",
      model: MODEL,
      choices: [{ index: 0, delta: { role: "assistant", tool_calls: calls.map((c, i) => ({ index: i, id: `call_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }],
    },
    { id: "c1", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: USAGE },
  ];
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * Scripted model: the part submits `drafts`; the verifier confirms every draft it is shown, citing `decidingLine` (by
 * default the line this diff changed).
 */
function fakeLlm(drafts: unknown[], decidingLine = "src/billing/invoice.ts:5") {
  const critiqueUsers: string[] = [];
  const fetch: FetchLike = async (_input, init) => {
    const body = JSON.parse(String(init.body));
    const messages = body.messages as { role: string; content: string | null }[];
    const system = messages[0]?.content ?? "";
    const user = messages.find((m) => m.role === "user")?.content ?? "";
    if (system === PART_SYSTEM_PROMPT) return toolCalls([{ name: "submit_review", args: { findings: drafts, summary: "Adds tax to invoices." } }]);
    if (system === SYSTEM_PASS_PROMPT || system === SECURITY_PASS_PROMPT) return toolCalls([{ name: "submit_review", args: { findings: [] } }]);
    if (system === VERIFY_SYSTEM_PROMPT) {
      critiqueUsers.push(user);
      const verdict = { verdict: "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: [decidingLine], reason: "Shown by the quoted line." };
      return toolCalls([{ name: "submit_verdict", args: verdict }]);
    }
    throw new Error(`unexpected prompt: ${system.slice(0, 60)}`);
  };
  return { fetch, critiqueUsers };
}

async function setupRepo(shard: string, drafts: unknown[], decidingLine?: string) {
  const github = fakeGitHub();
  const llm = fakeLlm(drafts, decidingLine);
  setReviewRuntime({
    github: () => new GitHubClient({ auth: { token: GH_TOKEN }, fetch: github.fetch, sleep: async () => undefined }),
    llmFetch: llm.fetch,
  });
  const repoId = await ok("mutation", "repos:upsert", { githubRepoId: 5353, owner: "acme", name: "ledger", defaultBranch: "main", enabled: true, autoReview: true }, shard);
  const endpointId = await ok("mutation", "endpoints:create", { name: "llm", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 8 }, shard);
  await run("reviews:configurePipeline", { repoId, endpointId, reviewModel: MODEL, timeBudgetSeconds: 60 }, shard);
  const enqueue = async () =>
    (await ok("mutation", "reviews:enqueue", { repoId, prNumber: PR, prTitle: "Add tax", prAuthor: "octo", baseSha: BASE_SHA, headSha: HEAD, trigger: "manual" }, shard)).reviewId as string;
  return { repoId: repoId as string, github, llm, enqueue };
}

function seedReview(shard: string, repoId: string, fields: Record<string, unknown> = {}) {
  return insert(shard, "reviews", {
    repoId, prNumber: PR, prTitle: "Add tax", prAuthor: "octo", baseSha: BASE_SHA, headSha: HEAD, trigger: "manual", status: "completed",
    filesChanged: 1, filesReviewed: 1, filesSkipped: 0, findingsPosted: 1, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0,
    totalReasoningTokens: 0, estimatedUsd: 0, estimatedPlanCredits: 0, startedAt: Date.now(), ...fields,
  });
}

function seedFinding(shard: string, repoId: string, reviewId: string, fields: Record<string, unknown> = {}) {
  return insert(shard, "findings", {
    reviewId, repoId, prNumber: PR, path: "src/billing/invoice.ts", line: 5, severity: "high", category: "correctness", confidence: 0.9,
    title: "Tax is added to totals without rounding", body: "Totals carry fractional cents.", status: "posted", createdAt: Date.now(), ...fields,
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Drafts written for these scenarios
// ---------------------------------------------------------------------------------------------------------------

const D = {
  /** Right code, wrong line number (small models miscount). */
  miscounted: {
    path: "src/billing/invoice.ts", line: 9, severity: "high", category: "correctness", confidence: 0.9,
    title: "Tax is added to totals without rounding",
    body: "`computeTax` returns `amount * 0.2` unrounded, so `createInvoice` stores totals with fractional cents.",
    evidence: "const total = amount + computeTax(amount);",
    quote: "  const total = amount + computeTax(amount);",
  },
  /** Code the model invented. */
  invented: {
    path: "src/billing/invoice.ts", line: 5, severity: "high", category: "correctness", confidence: 0.85,
    title: "Total is truncated instead of rounded",
    body: "`Math.trunc` drops the cents, so every invoice is under-billed.",
    evidence: "const total = Math.trunc(amount);",
    quote: "const total = Math.trunc(amount);",
  },
  /** A request, not a defect. */
  hedged: {
    path: "src/billing/invoice.ts", line: 6, severity: "medium", category: "api-contract", confidence: 0.7,
    title: "Verify the invoice shape",
    body: "Please confirm that callers expect `total` in the returned object.",
    evidence: "return { id, total };",
    quote: "return { id, total };",
  },
  /** The PR #31 shape: an existing export said not to exist. */
  absent: {
    path: "src/billing/invoice.ts", line: 2, severity: "critical", category: "correctness", confidence: 0.95,
    title: "Import of a helper that does not exist",
    body: "`computeTax` does not exist in `./tax`, so loading the module throws.",
    evidence: 'import { computeTax } from "./tax";',
    quote: 'import { computeTax } from "./tax";',
  },
  /** A legacy-shaped draft with no quote. */
  noQuote: {
    path: "src/billing/invoice.ts", line: 6, severity: "medium", category: "correctness", confidence: 0.8,
    title: "Empty invoice id is accepted",
    body: "`createInvoice('')` stores an invoice no lookup can find, so it is lost.",
    evidence: "return { id, total };",
  },
};

afterEach(() => {
  setReviewRuntime(null);
});

describe("submit_review quote", () => {
  it("is required by the schema and read from strings or line arrays", () => {
    const schema = SUBMIT_REVIEW_TOOL.parameters as any;
    expect(schema.properties.findings.items.required).toContain("quote");
    const parsed = parseSubmitReview({ findings: [{ ...D.miscounted, quote: ["  const total = amount + computeTax(amount);", "  return { id, total };"] }, D.noQuote] }, { source: "review_part" });
    expect(parsed.ok && parsed.findings.map((f) => f.quote)).toEqual(["  const total = amount + computeTax(amount);\n  return { id, total };", undefined]);
  });
});

describe("evidence gates in the review workflow", () => {
  it("re-anchors, drops invented, hedged and refuted drafts before critique, and reports why", async () => {
    const shard = "org:gates-e2e";
    const { github, llm, enqueue } = await setupRepo(shard, [D.miscounted, D.invented, D.hedged, D.absent, D.noQuote]);
    const reviewId = await enqueue();
    const { review, findings } = await waitForReview(shard, reviewId);
    expect(review.status).toBe("completed");

    const by = (title: string) => findings.find((f: any) => f.title === title);
    expect(by(D.miscounted.title)).toMatchObject({ status: "posted", line: 5, gateOutcome: "reanchored", symbol: "createInvoice", gateDetail: "re-anchored 9 → 5" });
    expect(by(D.miscounted.title).quote).toBe("  const total = amount + computeTax(amount);");
    expect(by(D.invented.title)).toMatchObject({ status: "dismissed", gateOutcome: "quote_not_found" });
    expect(by(D.hedged.title)).toMatchObject({ status: "dismissed", gateOutcome: "hedging" });
    expect(by(D.absent.title)).toMatchObject({ status: "dismissed", gateOutcome: "absence_refuted" });
    expect(by(D.absent.title).gateDetail).toContain("src/billing/tax.ts:3: export function computeTax(amount: number): number {");
    expect(by(D.noQuote.title)).toMatchObject({ status: "posted", gateOutcome: "unanchored", gateDetail: "no quote" });

    // Critique only ever saw the survivors.
    const shown = llm.critiqueUsers.join("\n");
    expect(shown).toContain(D.miscounted.title);
    expect(shown).not.toContain(D.invented.title);
    expect(shown).not.toContain(D.hedged.title);
    expect(shown).not.toContain(D.absent.title);

    // One diagnostics line in the review body, every outcome in the trace.
    const body = github.posted.at(-1)!.body;
    expect(body).toContain("evidence gates: 5 checked, 3 dropped (1 quote not found, 1 hedging, 1 absence refuted), 1 re-anchored, 1 unanchored");
    expect(github.posted.at(-1)!.comments.find((c) => c.body.includes("without rounding"))?.line).toBe(5);
    const gates = (await (await env.EMBER_FILES.get(`traces/gates-e2e/${reviewId}/gates.json`))!.json()) as any;
    expect(gates.summary.dropped).toEqual({ quote_not_found: 1, hedging: 1, absence_refuted: 1 });
    expect(gates.results.find((r: any) => r.title === D.miscounted.title)).toMatchObject({ outcome: "reanchored", from: 9, line: 5 });
    const trace = (await (await env.EMBER_FILES.get(review.r2TraceKey))!.json()) as any;
    expect(trace.diagnostics.gates).toMatchObject({ checked: 5, kept: 2, reanchored: 1, unanchored: 1 });
  });

  it("holds back an unanchored draft whose deciding lines miss the changed code", async () => {
    const shard = "org:gates-unanchored";
    const { llm, enqueue } = await setupRepo(shard, [D.noQuote], "src/billing/invoice.ts:6");
    const reviewId = await enqueue();
    const { findings } = await waitForReview(shard, reviewId);
    const row = findings.find((f: any) => f.title === D.noQuote.title);
    // Confirmed, but on an unchanged line: the location is only the reviewer's word, so it is not posted inline.
    expect(row).toMatchObject({ status: "dismissed", gateOutcome: "unanchored", critiqueGrade: "likely", verifier: { verdict: "confirmed", decidingLines: ["src/billing/invoice.ts:6"] } });
    expect(llm.critiqueUsers[0]).toContain("Anchor: unverified.");
  });

  it("drops a draft the maintainer already rejected in this PR", async () => {
    const shard = "org:gates-memory";
    const { repoId, enqueue } = await setupRepo(shard, [D.miscounted, D.noQuote]);
    const earlier = await seedReview(shard, repoId);
    const rejected = await seedFinding(shard, repoId, earlier, { title: "Totals not rounded after adding tax", symbol: "createInvoice", githubCommentId: 4401 });
    await ok("mutation", "findings:feedback", { findingId: rejected, feedback: "dismiss", reason: "amounts are rounded at the payment edge", proposeRule: false }, shard);
    const memory = await rows(shard, "rejectedFindings");
    expect(memory).toHaveLength(1);
    expect(memory[0]).toMatchObject({ findingId: rejected, path: "src/billing/invoice.ts", symbol: "createInvoice", category: "correctness", source: "dismissal" });

    const reviewId = await enqueue();
    const { findings } = await waitForReview(shard, reviewId);
    const repeat = findings.find((f: any) => f.reviewId === reviewId && f.title === D.miscounted.title);
    expect(repeat).toMatchObject({ status: "dismissed", gateOutcome: "previously_rejected" });
    expect(repeat.gateDetail).toContain("rejected earlier in this PR");
    expect(findings.find((f: any) => f.title === D.noQuote.title)?.status).toBe("posted");

    // Marking it helpful again forgets the rejection.
    await ok("mutation", "findings:feedback", { findingId: rejected, feedback: "helpful" }, shard);
    expect(await rows(shard, "rejectedFindings")).toHaveLength(0);
  });

  it("keeps quote-less drafts and skips the hedging gate when the profile says so", async () => {
    const shard = "org:gates-profile";
    const { repoId, enqueue } = await setupRepo(shard, [D.hedged, D.invented]);
    await ok("mutation", "profiles:setRepoProfile", { repoId, values: { "gates.hedging": false, "gates.quote": "prefer" } }, shard);
    const reviewId = await enqueue();
    const { findings } = await waitForReview(shard, reviewId);
    expect(findings.find((f: any) => f.title === D.hedged.title)?.gateOutcome).toBe("passed");
    expect(findings.find((f: any) => f.title === D.invented.title)?.gateOutcome).toBe("unanchored");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Thread state sync
// ---------------------------------------------------------------------------------------------------------------

function repoPayload(id: number, fullName: string) {
  return { id, node_id: `R_${id}`, name: fullName.split("/")[1], full_name: fullName, private: false, default_branch: "main" };
}

function threadEvent(action: "resolved" | "unresolved", fullName: string, repoId: number, installationId: number, commentIds: number[]) {
  return {
    action,
    thread: { node_id: "PRRT_1", comments: commentIds.map((id) => ({ id, body: "finding", user: { login: "prunae[bot]" } })) },
    pull_request: { number: PR, head: { sha: HEAD }, base: { sha: BASE_SHA } },
    repository: repoPayload(repoId, fullName),
    installation: { id: installationId },
    sender: { login: "maintainer", type: "User" },
  };
}

describe("review thread state", () => {
  it("closes findings when their thread is resolved on GitHub and turns the check green once none is open", async () => {
    const installationId = 9301;
    const githubRepoId = 93_001;
    await deliver("installation", {
      action: "created",
      installation: { id: installationId, account: { login: "Threadco", id: installationId, type: "Organization" }, suspended_at: null },
      repositories: [repoPayload(githubRepoId, "threadco/app")],
      sender: { login: "admin", type: "User" },
    });
    const shard = "org:threadco";
    const repoId = (await ok("query", "repos:list", {}, shard)).find((r: any) => r.githubRepoId === githubRepoId)._id as string;
    const checkUpdates: any[] = [];
    const adapter = {
      updateCheckRun: async (_owner: string, _repo: string, id: number, update: { conclusion?: string }) => {
        checkUpdates.push({ id, ...update });
        return { id, name: "prunae/review", headSha: HEAD, status: "completed", conclusion: update.conclusion ?? null, htmlUrl: null, detailsUrl: null } as any;
      },
    };
    setReviewRuntime({ github: () => adapter as unknown as ReviewGitHub });
    const reviewId = await seedReview(shard, repoId, { githubCheckRunId: 7300, verdict: "request_changes", findingsPosted: 2 });
    const a = await seedFinding(shard, repoId, reviewId, { githubCommentId: 7001 });
    const b = await seedFinding(shard, repoId, reviewId, { githubCommentId: 7002, title: "Ledger write is not awaited", line: 6 });
    const status = async (id: string) => (await rows(shard, "findings")).find((f) => f._id === id);

    const first = await deliver("pull_request_review_thread", threadEvent("resolved", "threadco/app", githubRepoId, installationId, [7001, 7101]));
    expect(first.status).toBe(202);
    expect(JSON.stringify(first.body)).toContain('"kind":"review_thread"');
    expect(await status(a)).toMatchObject({ status: "resolved", resolvedVia: "github_thread" });
    expect((await status(b)).status).toBe("posted");

    await deliver("pull_request_review_thread", threadEvent("resolved", "threadco/app", githubRepoId, installationId, [7002]));
    await waitFor(async () => checkUpdates.length, (n) => n >= 1);
    expect(checkUpdates[0]).toMatchObject({ id: 7300, status: "completed", conclusion: "success" });
    expect(checkUpdates[0].output.title).toBe("Every finding resolved on GitHub");

    // Reopening a thread reopens its finding and the check fails again.
    await deliver("pull_request_review_thread", threadEvent("unresolved", "threadco/app", githubRepoId, installationId, [7002]));
    expect((await status(b)).status).toBe("posted");
    // Each resolved thread refreshes the check on its own, so both may have found nothing open and turned it green.
    await waitFor(async () => checkUpdates.at(-1).conclusion, (conclusion) => conclusion === "failure");

    // A thread with no Prunae finding changes nothing.
    const other = await deliver("pull_request_review_thread", threadEvent("resolved", "threadco/app", githubRepoId, installationId, [123]));
    expect(JSON.stringify(other.body)).toContain('"changed":0');
    const ignored = await deliver("pull_request_review_thread", { ...threadEvent("resolved", "threadco/app", githubRepoId, installationId, [7002]), action: "created" });
    expect(JSON.stringify(ignored.body)).toContain("unhandled_action:created");
  });

  it("syncs threads resolved since the last round before gating the next one", async () => {
    const shard = "org:gates-threads";
    const repoId = await ok("mutation", "repos:upsert", { githubRepoId: 5454, owner: "acme", name: "sync", defaultBranch: "main", enabled: true, autoReview: true }, shard);
    const earlier = await seedReview(shard, repoId);
    const resolvedOnGitHub = await seedFinding(shard, repoId, earlier, { githubCommentId: 7501 });
    const stillOpen = await seedFinding(shard, repoId, earlier, { githubCommentId: 7502, title: "Ledger write is not awaited" });
    const current = await seedReview(shard, repoId, { status: "reviewing", startedAt: Date.now() + 1 });
    const thread = (root: number, isResolved: boolean) => ({
      id: `T${root}`, path: "src/billing/invoice.ts", line: 5, startLine: null, originalLine: 5, originalStartLine: null, diffSide: "RIGHT", isResolved,
      isOutdated: false, resolvedByLogin: isResolved ? "maintainer" : null,
      comments: [{ id: `C${root}`, databaseId: root, body: "", authorLogin: "prunae[bot]", authorType: "Bot", createdAt: "", url: "", replyToDatabaseId: null }],
    });
    setReviewRuntime({ github: () => ({ listReviewThreads: async () => [thread(7501, true), thread(7502, false)] }) as unknown as ReviewGitHub });
    const summary = await run("gates:run", { reviewId: current }, shard);
    expect(summary).toMatchObject({ checked: 0, threadsResolved: 1 });
    const all = await rows(shard, "findings");
    expect(all.find((f) => f._id === resolvedOnGitHub)).toMatchObject({ status: "resolved", resolvedVia: "github_thread" });
    expect(all.find((f) => f._id === stillOpen)?.status).toBe("posted");
    // The next round's priorOpen no longer carries it.
    const inputs = await run("reviews:publishInputs", { reviewId: current }, shard);
    expect(inputs.priorOpen.map((f: any) => f._id)).toEqual([stillOpen]);
  });
});
