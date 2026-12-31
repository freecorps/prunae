import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { signGitHubPayload } from "../src/github/signature.ts";
import { escapeXml, renderBadge } from "../src/badges/svg.ts";
import { selectRelevantRules, scoreRules, tokenizeForRetrieval, type RetrievableRule } from "../src/context/rulesRetrieval.ts";
import { RULE_DRAFT_SYSTEM_PROMPT } from "../src/rules/draft.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";

const BASE = "http://prunae.test";
const WEBHOOK_SECRET = "whsec_test_prunae";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
/** A signed-in member of `shard`'s organization (test tokens: `user:<sub>|<email>|<name>|<org>`). */
const userOf = (shard: string) => ({
  authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});
const MODEL = "deepseek-v4.1-flash";

let deliverySeq = 0;

async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const res = await SELF.fetch(`${BASE}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": `rules-${Date.now()}-${++deliverySeq}`,
      "x-hub-signature-256": await signGitHubPayload(WEBHOOK_SECRET, body),
    },
    body,
  });
  return { status: res.status, body: (await res.json()) as any };
}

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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function repoPayload(id: number, fullName: string) {
  return { id, node_id: `R_${id}`, name: fullName.split("/")[1], full_name: fullName, private: false, default_branch: "main" };
}

async function install(login: string, installationId: number, repos: { id: number; name: string }[]) {
  await deliver("installation", {
    action: "created",
    installation: { id: installationId, account: { login, id: installationId, type: "Organization" }, suspended_at: null },
    repositories: repos.map((r) => repoPayload(r.id, `${login}/${r.name}`)),
    sender: { login: "admin", type: "User" },
  });
  const shard = `org:${login.toLowerCase()}`;
  const list = await ok("query", "repos:list", {}, shard);
  const repoIds = Object.fromEntries(repos.map((r) => [r.name, list.find((x: any) => x.githubRepoId === r.id)._id as string]));
  return { shard, repoIds };
}

let reviewSeq = 0;

async function seedReview(shard: string, repoId: string, fields: Record<string, unknown> = {}) {
  const now = Date.now();
  return insert(shard, "reviews", {
    repoId,
    prNumber: 1,
    prTitle: "Change",
    prAuthor: "dev",
    baseSha: "a".repeat(40),
    headSha: `${String(++reviewSeq).padStart(4, "0")}${"b".repeat(36)}`,
    trigger: "manual",
    status: "completed",
    filesChanged: 4,
    filesReviewed: 4,
    filesSkipped: 0,
    findingsPosted: 0,
    totalInputTokens: 0,
    totalCachedTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    startedAt: now,
    ...fields,
  });
}

async function seedFinding(shard: string, repoId: string, reviewId: string, fields: Record<string, unknown> = {}) {
  return insert(shard, "findings", {
    reviewId,
    repoId,
    prNumber: 1,
    path: "src/payments/charge.ts",
    line: 12,
    severity: "medium",
    category: "style",
    confidence: 0.7,
    title: "Prefer early return",
    body: "Nested conditionals make the charge flow harder to read.",
    status: "posted",
    createdAt: Date.now(),
    ...fields,
  });
}

const USAGE = { prompt_tokens: 300, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 } };

function textAnswer(text: string): Response {
  const chunks = [
    { id: "c", model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
    { id: "c", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: USAGE },
  ];
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
  setReviewRuntime(null);
});

// ---------------------------------------------------------------------------------------------------------------
// #21: finding feedback → governed rule proposals
// ---------------------------------------------------------------------------------------------------------------

describe("finding feedback", () => {
  it("dismiss marks the finding dismissed and drafts one pending rule with a non-thinking call; helpful restores it", async () => {
    const { shard, repoIds } = await install("Feedco", 8101, [{ id: 81_001, name: "pay" }]);
    const repoId = repoIds.pay!;
    const endpointId = await ok("mutation", "endpoints:create", { name: "llm", provider: "opendesign", baseUrl: "https://llm.test/v1", secretRef: "", maxConcurrency: 4 }, shard);
    await run("reviews:configurePipeline", { repoId, endpointId, reviewModel: MODEL }, shard);
    const llmCalls: any[] = [];
    const llmFetch: FetchLike = async (_input, init) => {
      const body = JSON.parse(String(init.body));
      llmCalls.push(body);
      if (body.messages[0].content !== RULE_DRAFT_SYSTEM_PROMPT) return textAnswer("unexpected");
      return textAnswer(
        JSON.stringify({
          rule: "Do not flag nested conditionals in src/payments/** when each branch handles a distinct charge state.",
          pathGlob: "src/payments/**",
          rationale: "The team prefers explicit branches for charge states.",
        }),
      );
    };
    setReviewRuntime({ llmFetch });

    const reviewId = await seedReview(shard, repoId);
    const findingId = await seedFinding(shard, repoId, reviewId);
    // A rule created after review was never shown to the model.
    const coveringRule = await ok("mutation", "rules:create", { rule: "Keep payment code explicit and easy to audit.", pathGlob: "src/payments/**", source: "manual", active: true }, shard);

    expect(await ok("mutation", "findings:feedback", { findingId, feedback: "dismiss", reason: "we prefer explicit branches" }, shard)).toBeNull();
    const finding = (await rows(shard, "findings")).find((f) => f._id === findingId);
    expect(finding).toMatchObject({ status: "dismissed", feedback: "dismiss", feedbackReason: "we prefer explicit branches" });

    // The proposal is pending at once (deterministic draft), then rewritten by the LLM draft.
    const drafted = await waitFor(
      async () => (await ok("query", "rules:list", {}, shard)).find((r: any) => r.sourceFindingId === findingId),
      (r) => r?.rule?.startsWith("Do not flag nested conditionals") === true,
    );
    expect(drafted).toMatchObject({ status: "pending", active: false, source: "feedback", pathGlob: "src/payments/**", repoId, origin: "feedco/pay#1" });
    expect(llmCalls).toHaveLength(1);
    expect(llmCalls[0].reasoning_effort).toBe("none");
    expect(llmCalls[0].temperature).toBe(0);
    expect(llmCalls[0].messages.map((m: any) => m.role)).toEqual(["system", "user"]);
    expect(llmCalls[0].messages[1].content).toContain("Prefer early return");
    expect(llmCalls[0].messages[1].content).toContain("we prefer explicit branches");
    const ledger = (await rows(shard, "usageLedger")).filter((r) => r.stage === "rule_extraction");
    expect(ledger).toHaveLength(1);

    const covering = (await ok("query", "rules:list", {}, shard)).find((r: any) => r._id === coveringRule);
    expect(covering.dismissCount).toBe(0);

    const history = await ok("query", "rules:history", { ruleId: drafted._id }, shard);
    expect(history.map((h: any) => h.action).sort()).toEqual(["rule.drafted", "rule.proposed"]);
    expect(history.find((h: any) => h.action === "rule.drafted").actor).toBe("system");

    // Dismissing again does not propose a second rule.
    await ok("mutation", "findings:feedback", { findingId, feedback: "dismiss" }, shard);
    expect((await ok("query", "rules:list", {}, shard)).filter((r: any) => r.sourceFindingId === findingId)).toHaveLength(1);

    // A posted finding without a comment ID can be a summary item. Reopen it as posted.
    await ok("mutation", "findings:feedback", { findingId, feedback: "helpful" }, shard);
    expect((await rows(shard, "findings")).find((f) => f._id === findingId)).toMatchObject({ status: "posted", feedback: "helpful" });

    const retracted = await seedFinding(shard, repoId, reviewId, {
      status: "dismissed", publication: "inline", feedback: "dismiss", retracted: true, verification: "fixed",
    });
    await ok("mutation", "findings:feedback", { findingId: retracted, feedback: "helpful" }, shard);
    const reopened = (await rows(shard, "findings")).find(f => f._id === retracted);
    expect(reopened).toMatchObject({ status: "posted", feedback: "helpful" });
    expect(reopened.retracted).toBeUndefined();
    expect(reopened.verification).toBeUndefined();

    const missing = await call("mutation", "findings:feedback", { findingId: reviewId, feedback: "helpful" }, shard);
    expect(missing.status).toBeGreaterThanOrEqual(400);
  });

  it("falls back to the deterministic draft without an LLM, and maps GitHub 👍 / 👎 reactions", async () => {
    const { shard, repoIds } = await install("Reactco", 8102, [{ id: 81_002, name: "api" }]);
    const repoId = repoIds.api!;
    const reviewId = await seedReview(shard, repoId);
    const thumbsDown = await seedFinding(shard, repoId, reviewId, { githubCommentId: 4401, path: "src/http/router.ts", title: "Unused import" });
    const thumbsUp = await seedFinding(shard, repoId, reviewId, { githubCommentId: 4402 });

    await run("findings:feedbackFromReaction", { githubRepoId: 81_002, prNumber: 1, githubCommentId: 4401, content: "-1", user: "dev" }, shard);
    await run("findings:feedbackFromReaction", { githubRepoId: 81_002, prNumber: 1, githubCommentId: 4402, content: "+1", user: "dev" }, shard);
    const findings = await rows(shard, "findings");
    expect(findings.find((f) => f._id === thumbsDown)).toMatchObject({ status: "dismissed", feedback: "dismiss" });
    expect(findings.find((f) => f._id === thumbsUp)).toMatchObject({ status: "posted", feedback: "helpful" });

    const proposal = (await ok("query", "rules:list", {}, shard)).find((r: any) => r.sourceFindingId === thumbsDown);
    expect(proposal.status).toBe("pending");
    expect(proposal.rule).toContain('Do not report "Unused import"');
    expect(proposal.pathGlob).toBe("src/http/**");
  });

  it("dismisses and restores every published location of an issue in its review, as one vote", async () => {
    const { shard, repoIds } = await install("Groupco", 8103, [{ id: 81_003, name: "api" }]);
    const repoId = repoIds.api!;
    const reviewId = await seedReview(shard, repoId, { prNumber: 1 });
    const otherReview = await seedReview(shard, repoId, { prNumber: 1 });
    const ruleId = await ok("mutation", "rules:create", { rule: "Validate every request body before using it.", source: "manual", active: true }, shard);
    const group = { publication: "inline", groupKey: "correctness:x", githubCommentId: 77, severity: "high", ruleId };
    const a = await seedFinding(shard, repoId, reviewId, { ...group, path: "src/a.ts" });
    const b = await seedFinding(shard, repoId, reviewId, { ...group, path: "src/b.ts" });
    const fixed = await seedFinding(shard, repoId, reviewId, { ...group, path: "src/c.ts", status: "resolved" });
    const nit = await seedFinding(shard, repoId, reviewId, { groupKey: "correctness:x", path: "src/d.ts", status: "draft" });
    const elsewhere = await seedFinding(shard, repoId, otherReview, group);
    const unrelated = await seedFinding(shard, repoId, reviewId, { ...group, groupKey: "correctness:y", githubCommentId: 78 });
    const state = async (id: string) => {
      const f = (await rows(shard, "findings")).find((row) => row._id === id);
      return [f.status, f.feedback ?? null];
    };
    const counts = async () => (await rows(shard, "reviews")).find((r) => r._id === reviewId).pulseCounts;
    const outcome = async () => ({
      proposals: (await ok("query", "rules:list", {}, shard)).filter((r: any) => r.source === "feedback").length,
      dismissCount: (await ok("query", "rules:list", {}, shard)).find((r: any) => r._id === ruleId).dismissCount,
      rejected: (await rows(shard, "rejectedFindings")).map((r) => r.findingId).sort(),
    });

    await ok("mutation", "findings:feedback", { findingId: b, feedback: "dismiss" }, shard);
    expect(await state(b)).toEqual(["dismissed", "dismiss"]);
    expect(await state(a)).toEqual(["dismissed", null]);
    expect(await state(fixed)).toEqual(["resolved", null]);
    expect(await state(nit)).toEqual(["draft", null]);
    expect(await state(elsewhere)).toEqual(["posted", null]);
    expect(await state(unrelated)).toEqual(["posted", null]);
    expect(await counts()).toMatchObject({ posted: 4, accepted: 0, rejected: 1 });
    const once = { proposals: 1, dismissCount: 1, rejected: [a, b].sort() };
    expect(await outcome()).toEqual(once);
    expect((await ok("query", "digests:generate", { orgName: "Groupco", days: 7 }, shard)).data.findings.dismissed).toBe(1);

    // The shared comment gets a 👎 as well: it resolves to the first location, and still is the same dismissal.
    await run("findings:feedbackFromReaction", { githubRepoId: 81_003, prNumber: 1, githubCommentId: 77, content: "-1", user: "dev" }, shard);
    expect(await counts()).toMatchObject({ rejected: 1 });
    expect(await outcome()).toEqual(once);

    await ok("mutation", "findings:feedback", { findingId: a, feedback: "helpful" }, shard);
    expect(await state(a)).toEqual(["posted", null]);
    expect(await state(b)).toEqual(["posted", "helpful"]);
    expect(await counts()).toMatchObject({ accepted: 1, rejected: 0 });
    expect((await outcome()).rejected).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// #21: rule governance with the audit trail
// ---------------------------------------------------------------------------------------------------------------

describe("rules governance", () => {
  it("creates, edits, disables, approves, rejects and removes rules, auditing every action", async () => {
    const { shard, repoIds } = await install("Govco", 8201, [{ id: 82_001, name: "web" }]);
    const repoId = repoIds.web!;

    const manual = await ok("mutation", "rules:create", { rule: "Always validate request bodies with zod.", rationale: "Security baseline", pathGlob: "src/api/**", repoId, source: "manual", active: true }, shard);
    const proposal = await ok("mutation", "rules:create", { rule: "Allow console.log in scripts/** for CLI output.", source: "feedback", active: false }, shard);
    const off = await ok("mutation", "rules:create", { rule: "Prefer named exports over default exports.", source: "manual", active: false }, shard);
    const listed = await ok("query", "rules:list", {}, shard);
    const status = (id: string) => listed.find((r: any) => r._id === id)?.status;
    expect([status(manual), status(proposal), status(off)]).toEqual(["active", "pending", "disabled"]);

    // Edit, clear the rationale, disable and re-enable.
    await ok("mutation", "rules:update", { ruleId: manual, rule: "Always validate request bodies with zod schemas.", rationale: null }, shard);
    await ok("mutation", "rules:update", { ruleId: manual, active: false }, shard);
    await ok("mutation", "rules:update", { ruleId: manual, active: true, pathGlob: null }, shard);
    const edited = (await ok("query", "rules:list", {}, shard)).find((r: any) => r._id === manual);
    expect(edited).toMatchObject({ rule: "Always validate request bodies with zod schemas.", active: true, status: "active" });
    expect(edited.rationale).toBeUndefined();
    expect(edited.pathGlob).toBeUndefined();

    // Approve the proposal with an edit; reject another one (hidden unless asked for).
    await ok("mutation", "rules:approve", { ruleId: proposal, pathGlob: "scripts/**" }, shard);
    const toReject = await ok("mutation", "rules:create", { rule: "Never flag TODO comments anywhere.", source: "feedback", active: false }, shard);
    await ok("mutation", "rules:reject", { ruleId: toReject, reason: "too broad" }, shard);
    const visible = await ok("query", "rules:list", {}, shard);
    expect(visible.find((r: any) => r._id === proposal)).toMatchObject({ status: "active", active: true, pathGlob: "scripts/**" });
    expect(visible.find((r: any) => r._id === toReject)).toBeUndefined();
    const all = await ok("query", "rules:list", { includeRejected: true }, shard);
    expect(all.find((r: any) => r._id === toReject)).toMatchObject({ status: "rejected", active: false });

    // Activating a pending proposal through `update` (the web's approve) is an approval too.
    const viaUpdate = await ok("mutation", "rules:create", { rule: "Allow any in generated code under gen/**.", source: "feedback", active: false }, shard);
    await ok("mutation", "rules:update", { ruleId: viaUpdate, active: true }, shard);

    await ok("mutation", "rules:remove", { ruleId: off }, shard);
    expect((await ok("query", "rules:list", { includeRejected: true }, shard)).find((r: any) => r._id === off)).toBeUndefined();

    const history = await ok("query", "rules:history", { limit: 100 }, shard);
    const actionsOf = (id: string) => history.filter((h: any) => h.ruleId === id).map((h: any) => h.action).sort();
    expect(actionsOf(manual)).toEqual(["rule.created", "rule.disabled", "rule.enabled", "rule.updated"].sort());
    expect(actionsOf(proposal)).toEqual(["rule.approved", "rule.created"]);
    expect(actionsOf(toReject)).toEqual(["rule.created", "rule.rejected"]);
    expect(actionsOf(viaUpdate)).toEqual(["rule.approved", "rule.created"]);
    expect(actionsOf(off)).toEqual(["rule.created", "rule.removed"]);
    expect(history.find((h: any) => h.action === "rule.rejected").data).toMatchObject({ from: "pending", to: "rejected", reason: "too broad" });
    expect(history.every((h: any) => typeof h.at === "number")).toBe(true);

    // Validation.
    expect((await call("mutation", "rules:create", { rule: "short", source: "manual", active: true }, shard)).status).toBeGreaterThanOrEqual(400);
    expect((await call("mutation", "rules:create", { rule: "A perfectly reasonable rule text.", pathGlob: "../etc/**", source: "manual", active: true }, shard)).status).toBeGreaterThanOrEqual(400);
    expect((await call("mutation", "rules:update", { ruleId: off, active: true }, shard)).status).toBeGreaterThanOrEqual(400);
  });
});

it("finds a rule's history behind more than a page of other audit entries", async () => {
  const { shard } = await install("Histco", 8202, [{ id: 82_002, name: "web" }]);
  const ruleId = await ok("mutation", "rules:create", { rule: "Always round money to cents.", source: "manual", active: true }, shard);
  const other = await ok("mutation", "rules:create", { rule: "Another rule that is toggled.", source: "manual", active: true }, shard);
  for (let i = 0; i < 500; i++) await ok("mutation", "rules:update", { ruleId: other, active: i % 2 === 1 }, shard);
  expect((await ok("query", "rules:history", { ruleId }, shard)).map((h: any) => [h.action, h.ruleId])).toEqual([["rule.created", ruleId]]);
  expect(await ok("query", "rules:history", { limit: 7 }, shard)).toHaveLength(7);
});

describe("findings:snippet", () => {
  const PATH = "src/payments/charge.ts";
  const FILE = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`];
  const call = async (findingId: string, shard: string) => {
    const res = await SELF.fetch(`${BASE}/api/action`, { method: "POST", headers: userOf(shard), body: JSON.stringify({ fn: "findings:snippet", args: { findingId }, shard }) });
    return { status: res.status, body: (await res.json()) as any };
  };

  it("returns the head-side code around a finding from its review's diff, redacted", async () => {
    const { shard, repoIds } = await install("Snipco", 8151, [{ id: 81_501, name: "pay" }]);
    const repoId = repoIds.pay!;
    const key = "diffs/snipco/pay/1/head.diff";
    await env.EMBER_FILES.put(key, [
      ...FILE, "@@ -8,9 +8,10 @@", ...["a8", "a9", "a10"].map((l) => ` ${l}`), "-old11", "+new11", '+const key = "sk-live-0123456789abcdefghijkl";',
      ...["a13", "a14", "a15", "a16", "a17"].map((l) => ` ${l}`), "@@ -40,1 +41,1 @@", " far", "",
    ].join("\n"));
    const reviewId = await seedReview(shard, repoId, { r2DiffKey: key });
    const inDiff = await seedFinding(shard, repoId, reviewId, { path: PATH, line: 12 });
    const { status, body } = await call(inDiff, shard);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.value.startLine).toBe(8);
    const lines = body.value.code.split("\n");
    expect(lines.slice(0, 4)).toEqual(["a8", "a9", "a10", "new11"]);
    expect(lines.slice(5)).toEqual(["a13", "a14", "a15", "a16"]);
    expect(body.value.code).not.toContain("sk-live-0123456789");

    // Outside the diff, in another file, or without an archived diff: nothing to show.
    for (const fields of [{ line: 30 }, { path: "src/other.ts" }]) {
      expect((await call(await seedFinding(shard, repoId, reviewId, fields), shard)).body.value).toBeNull();
    }
    const bare = await seedFinding(shard, repoId, await seedReview(shard, repoId));
    expect((await call(bare, shard)).body.value).toBeNull();

    // Another organization cannot read it.
    const other = await install("Snipother", 8152, [{ id: 81_502, name: "pay" }]);
    expect((await call(inDiff, other.shard)).body.value ?? null).toBeNull();
  });
});

describe("rule retrieval", () => {
  it.each([
    ["parsing", "parse"], ["parsed", "parse"], ["parses", "parse"], ["totals", "total"], ["retries", "retry"], ["caches", "caching"], ["strings", "string"],
    ["sessão", "sessao"], ["SESSÃO", "sessa\u0303o"], ["validações", "validacoes"],
  ])("%s and %s are one term", (a, b) => {
    expect(tokenizeForRetrieval(a)).toEqual(tokenizeForRetrieval(b));
    expect(tokenizeForRetrieval(a)).toHaveLength(1);
  });

  it("reads words of any script, splits identifiers and leaves stop words out", () => {
    expect(tokenizeForRetrieval("Используйте parseInvoiceTotal, never uses this")).toEqual(["используите", "parseinvoicetotal", "pars", "invoic", "total"]);
  });

  const rules: RetrievableRule[] = [
    { id: "sql", rule: "Use parameterized SQL queries; never interpolate user input into query strings.", pathGlob: "src/db/**", active: true, hitCount: 10 },
    { id: "react", rule: "React components must not call hooks conditionally.", pathGlob: "src/ui/**/*.tsx", active: true, hitCount: 5 },
    { id: "global", rule: "Log errors with the request id.", active: true, hitCount: 2 },
    { id: "noisy", rule: "Interpolate SQL only through the query builder.", pathGlob: "src/**", active: true, hitCount: 0, dismissCount: 12 },
    { id: "off", rule: "Parameterized SQL queries everywhere.", pathGlob: "src/db/**", active: false },
    { id: "other-repo", repoId: "repo_b", rule: "Parameterized SQL queries in repo B.", pathGlob: "src/db/**", active: true },
  ];

  it("filters by scope and ranks by glob match, BM25 text relevance and keep rate", () => {
    const ranked = selectRelevantRules(rules, {
      paths: ["src/db/users.ts"],
      text: "const rows = await db.query(`SELECT * FROM users WHERE id = ${userId}`); // interpolated user input in SQL query",
      repoId: "repo_a",
    });
    expect(ranked.map((r) => r.id)).toEqual(["sql", "noisy", "global"]);
    // The React rule's glob does not match; inactive and other-repo rules never apply.
    const scored = scoreRules(rules, { paths: ["src/db/users.ts"], text: "sql query", repoId: "repo_a" });
    const sql = scored.find((s) => s.rule.id === "sql")!;
    const noisy = scored.find((s) => s.rule.id === "noisy")!;
    expect(sql.pathScore).toBeGreaterThan(noisy.pathScore);
    expect(sql.keepRate).toBeGreaterThan(noisy.keepRate);

    const ui = selectRelevantRules(rules, { paths: ["src/ui/forms/Login.tsx"], text: "useEffect inside if (open) { useState() }", repoId: "repo_a", topK: 2 });
    expect(ui.map((r) => r.id)).toEqual(["react", "noisy"]);
    expect(selectRelevantRules(rules, { paths: ["docs/readme.md"], repoId: "repo_a" }).map((r) => r.id)).toEqual(["global"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Dashboard + edge endpoints
// ---------------------------------------------------------------------------------------------------------------

describe("reviews:listRecent", () => {
  it("returns the org's most recent reviews, newest first, with their repository names", async () => {
    const { shard, repoIds } = await install("Recentco", 8301, [
      { id: 83_001, name: "alpha" },
      { id: 83_002, name: "beta" },
    ]);
    const now = Date.now();
    const old = await seedReview(shard, repoIds.alpha!, { startedAt: now - 3_000, prNumber: 1 });
    const newest = await seedReview(shard, repoIds.beta!, { startedAt: now - 1_000, prNumber: 2 });
    const middle = await seedReview(shard, repoIds.alpha!, { startedAt: now - 2_000, prNumber: 3 });
    const recent = await ok("query", "reviews:listRecent", {}, shard);
    expect(recent.map((r: any) => r._id)).toEqual([newest, middle, old]);
    expect(recent.map((r: any) => r.repoFullName)).toEqual(["recentco/beta", "recentco/alpha", "recentco/alpha"]);
    expect(await ok("query", "reviews:listRecent", { limit: 1 }, shard)).toHaveLength(1);
  });

  it("lists a repository's reviews by when they started, not by pull request number", async () => {
    const { shard, repoIds } = await install("Oldprco", 8302, [{ id: 83_003, name: "alpha" }]);
    const now = Date.now();
    for (let i = 0; i < 50; i++) await seedReview(shard, repoIds.alpha!, { prNumber: 100 + i, startedAt: now - 60_000 + i });
    const newest = await seedReview(shard, repoIds.alpha!, { prNumber: 3, startedAt: now, status: "reviewing" });
    const list = await ok("query", "reviews:listByRepo", { repoId: repoIds.alpha }, shard);
    expect(list).toHaveLength(50);
    expect(list[0]._id).toBe(newest);
    expect(list.map((r: any) => r.prNumber).slice(1, 3)).toEqual([149, 148]);
  });
});

describe("GET /badges/:owner/:repo.svg", () => {
  async function badge(path: string) {
    const res = await SELF.fetch(`${BASE}/badges/${path}`);
    return { res, text: await res.text() };
  }

  it("renders the latest verdict as a cacheable SVG", async () => {
    const { shard, repoIds } = await install("Badgeco", 8401, [
      { id: 84_001, name: "green" },
      { id: 84_002, name: "red" },
      { id: 84_003, name: "fresh" },
      { id: 84_004, name: "half" },
    ]);
    const now = Date.now();
    await seedReview(shard, repoIds.green!, { verdict: "request_changes", completedAt: now - 5_000 });
    await seedReview(shard, repoIds.green!, { verdict: "approve", completedAt: now - 1_000, filesReviewed: 11, filesChanged: 12 });
    await seedReview(shard, repoIds.red!, { verdict: "request_changes", completedAt: now });
    await seedReview(shard, repoIds.half!, { verdict: "partial", completedAt: now });

    const green = await badge("Badgeco/green.svg");
    expect(green.res.status).toBe(200);
    expect(green.res.headers.get("content-type")).toBe("image/svg+xml; charset=utf-8");
    expect(green.res.headers.get("cache-control")).toBe("public, max-age=300");
    expect(green.text.startsWith("<svg")).toBe(true);
    expect(green.text).toContain(">approved<");
    expect(green.text).toContain("<title>prunae: approved (Badgeco/green)</title>");

    expect((await badge("badgeco/green.svg?coverage=1")).text).toContain("approved · 11/12 files");
    expect((await badge("badgeco/red.svg")).text).toContain(">changes requested<");
    expect((await badge("badgeco/half.svg")).text).toContain(">partial<");
    expect((await badge("badgeco/fresh.svg")).text).toContain(">ready<");

    const unknown = await badge(`${encodeURIComponent("evil<&>")}/${encodeURIComponent('x"y')}.svg`);
    expect(unknown.res.status).toBe(200);
    expect(unknown.text).toContain(">not installed<");
    expect(unknown.text).toContain("evil&lt;&amp;&gt;/x&quot;y");
    expect(unknown.text).not.toContain("evil<&>");

    expect((await badge("badgeco/green")).res.status).toBe(404);
    expect((await badge("badgeco")).res.status).toBe(404);
    expect((await badge("a/b/c.svg")).res.status).toBe(404);
  });

  it("escapes everything it renders", () => {
    expect(escapeXml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;");
    const svg = renderBadge({ label: "pr<u>nae", message: "a&b", tone: "green" });
    expect(svg).toContain("pr&lt;u&gt;nae");
    expect(svg).toContain("a&amp;b");
    expect(svg).not.toMatch(/<u>/);
  });
});

describe("GET /traces/:reviewId", () => {
  it("serves the redacted R2 trace to signed-in users only", async () => {
    const { shard, repoIds } = await install("Traceco", 8501, [{ id: 85_001, name: "svc" }]);
    const key = "traces/traceco/review-1.json";
    const trace = { reviewId: "r1", calls: [{ stage: "review_part", apiKey: "[REDACTED]" }] };
    await env.EMBER_FILES.put(key, JSON.stringify(trace));
    const reviewId = await seedReview(shard, repoIds.svc!, { r2TraceKey: key, verdict: "approve" });
    const noTrace = await seedReview(shard, repoIds.svc!);

    expect((await SELF.fetch(`${BASE}/traces/${reviewId}?org=traceco`)).status).toBe(401);
    const auth = { authorization: userOf(shard).authorization };
    // No org named: the caller's active organization (its `org` claim).
    const implicit = await SELF.fetch(`${BASE}/traces/${reviewId}`, { headers: auth });
    expect(implicit.status).toBe(200);
    await implicit.arrayBuffer();
    // Naming any other organization (or a malformed one) is forbidden, never a lookup elsewhere.
    expect((await SELF.fetch(`${BASE}/traces/${reviewId}?org=${encodeURIComponent("bad shard!")}`, { headers: auth })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/traces/${noTrace}?org=traceco`, { headers: auth })).status).toBe(404);
    expect((await SELF.fetch(`${BASE}/traces/not-an-id?org=traceco`, { headers: auth })).status).toBe(404);

    const res = await SELF.fetch(`${BASE}/traces/${reviewId}?org=traceco`, { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-prunae-review-status")).toBe("completed");
    expect(res.headers.get("content-disposition")).toContain("prunae-trace-");
    expect(await res.json()).toEqual(trace);

    const viaShard = await SELF.fetch(`${BASE}/traces/${reviewId}?shard=${encodeURIComponent(shard)}`, { headers: auth });
    expect(viaShard.status).toBe(200);
    await viaShard.arrayBuffer();
  });
});
