import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { GitHubClient } from "../src/github/client.ts";
import { signGitHubPayload } from "../src/github/signature.ts";
import { CHAT_SYSTEM_PROMPT } from "../src/chat/tools.ts";
import { getReviewRuntime, setReviewRuntime } from "../src/review/runtime.ts";
import {
  buildEvidenceWindows,
  changedLines,
  claimsFix,
  classifyReplyFeedback,
  guardVerdict,
  hasReadableEvidence,
  parseReferences,
  parseVerdict,
  VERIFY_SYSTEM_PROMPT,
} from "../src/threads/evidence.ts";

const BASE = "http://prunae.test";
const WEBHOOK_SECRET = "whsec_test_prunae";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
/** A signed-in member of `shard`'s organization (test tokens: `user:<sub>|<email>|<name>|<org>`). */
const userOf = (shard: string) => ({
  authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});
const LLM_HOST = "https://llm.test/v1";
const MODEL = "deepseek-v4.1-flash";
const HEAD1 = "1111111111111111111111111111111111111111";
const HEAD2 = "2222222222222222222222222222222222222222";
const BASE_SHA = "0000000000000000000000000000000000000abc";

// ---------------------------------------------------------------------------------------------------------------
// Ember helpers
// ---------------------------------------------------------------------------------------------------------------

let deliverySeq = 0;

async function deliver(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const res = await SELF.fetch(`${BASE}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": `chat-${Date.now()}-${++deliverySeq}`,
      "x-hub-signature-256": await signGitHubPayload(WEBHOOK_SECRET, body),
    },
    body,
  });
  return { status: res.status, body: (await res.json()) as any };
}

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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const answered = (thread: any) => thread?.messages?.at(-1)?.role === "assistant" && thread.messages.at(-1).status !== "streaming";

// ---------------------------------------------------------------------------------------------------------------
// A repository whose PR was reviewed at HEAD1 and fixed at HEAD2 (the fix is in another file)
// ---------------------------------------------------------------------------------------------------------------

const TOTAL_TS = [
  'import { applyDiscount } from "./discount";',
  "",
  "export function cartTotal(items: { price: number }[], code?: string): number {",
  "  const subtotal = items.reduce((sum, item) => sum + item.price, 0);",
  "  return applyDiscount(subtotal, code);",
  "}",
  "",
].join("\n");

const DISCOUNT_TS = [
  "export function applyDiscount(amount: number, code?: string): number {",
  "  const pct = code === \"HALF\" ? 0.5 : 0;",
  "  // Never below zero: a stacked code could push the total negative.",
  "  return Math.max(0, amount - amount * pct);",
  "}",
  "",
].join("\n");

const GENERATED_TS = Array.from({ length: 3_000 }, (_, i) => `export const GENERATED_CONSTANT_${i} = ${i * 7919} as const; // generated row ${i}`).join("\n");

const HEAD1_FILES: Record<string, string> = {
  "src/cart/total.ts": TOTAL_TS,
  "src/checkout/caller.ts": "export function checkout(items: Item[]) {\n  if (!items.length) return 0;\n  return cartTotal(items);\n}",
};

const HEAD2_FILES: Record<string, string> = {
  "src/cart/total.ts": TOTAL_TS,
  "src/cart/discount.ts": DISCOUNT_TS,
  "src/huge/generated.ts": GENERATED_TS,
  "README.md": "# shop\n",
};

const DISCOUNT_PATCH = [
  "@@ -1,4 +1,5 @@",
  " export function applyDiscount(amount: number, code?: string): number {",
  "   const pct = code === \"HALF\" ? 0.5 : 0;",
  "-  return amount - amount * pct;",
  "+  // Never below zero: a stacked code could push the total negative.",
  "+  return Math.max(0, amount - amount * pct);",
  " }",
].join("\n");

const PR_DIFF = ["diff --git a/src/cart/discount.ts b/src/cart/discount.ts", "--- a/src/cart/discount.ts", "+++ b/src/cart/discount.ts", DISCOUNT_PATCH, ""].join("\n");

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

function fakeGitHub(owner: string, repo: string) {
  const calls: GitHubCall[] = [];
  let nextId = 90_000;
  const resolved = new Set<string>();
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    const accept = new Headers(init.headers).get("accept") ?? "";
    if (url.pathname === "/graphql") {
      const query = String(body?.query ?? "");
      if (query.includes("resolveReviewThread")) {
        resolved.add(String(body.variables.threadId));
        return json({ data: { resolveReviewThread: { thread: { id: body.variables.threadId, isResolved: true } } } });
      }
      const comment = (id: string, databaseId: number, login: string) => ({
        id,
        databaseId,
        body: "…",
        author: { login, __typename: login.endsWith("[bot]") ? "Bot" : "User" },
        createdAt: "2026-12-01T00:00:00Z",
        url: `https://github.com/${owner}/${repo}/pull/9#discussion_r${databaseId}`,
        replyTo: null,
      });
      const thread = (id: string, path: string, rootId: number) => ({
        id,
        path,
        line: 4,
        startLine: null,
        originalLine: 4,
        originalStartLine: null,
        diffSide: "RIGHT",
        isResolved: resolved.has(id),
        isOutdated: false,
        resolvedBy: null,
        comments: { nodes: [comment(`C_${rootId}`, rootId, "prunae[bot]")], pageInfo: { hasNextPage: false, endCursor: null } },
      });
      return json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [thread("PRRT_total", "src/cart/total.ts", 7001), thread("PRRT_missing", "src/cart/missing.ts", 7101)],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      });
    }
    const prefix = `/repos/${owner}/${repo}`.toLowerCase();
    const path = url.pathname.toLowerCase().startsWith(prefix) ? url.pathname.slice(prefix.length) : url.pathname;
    const collaborator = /^\/collaborators\/([^/]+)\/permission$/.exec(path)?.[1];
    if (collaborator === "flaky") return json({ message: "Forbidden" }, 403);
    if (collaborator) return json({ permission: collaborator === "dev" ? "write" : "read" });
    const pr = /^\/pulls\/(\d+)$/.exec(path);
    if (pr && method === "GET") {
      if (accept.includes("diff")) return new Response(PR_DIFF, { status: 200 });
      const number = Number(pr[1]);
      return json({
        id: number,
        node_id: `PR_${number}`,
        number,
        title: "Cart discounts",
        body: "",
        state: "open",
        draft: false,
        merged: false,
        merged_at: null,
        html_url: `https://github.com/${owner}/${repo}/pull/${number}`,
        user: { login: "dev", type: "User" },
        base: { ref: "main", sha: BASE_SHA, repo: { full_name: `${owner}/${repo}` } },
        head: { ref: "feat/cart", sha: HEAD2, repo: { full_name: `${owner}/${repo}` } },
        labels: [],
        additions: 2,
        deletions: 1,
        changed_files: 1,
        commits: 2,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-02T00:00:00Z",
      });
    }
    if (path.startsWith("/contents/")) {
      const file = decodeURIComponent(path.slice("/contents/".length));
      const ref = url.searchParams.get("ref");
      const text = ref === HEAD2 ? HEAD2_FILES[file] : ref === HEAD1 ? HEAD1_FILES[file] : undefined;
      if (text === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", path: file, sha: `blob-${file}`, size: text.length, encoding: "base64", content: utf8Base64(text) });
    }
    if (path.startsWith("/git/trees/")) {
      return json({
        sha: HEAD2,
        truncated: false,
        tree: Object.entries(HEAD2_FILES).map(([p, text]) => ({ path: p, mode: "100644", type: "blob", sha: `blob-${p}`, size: text.length })),
      });
    }
    if (path === `/compare/${HEAD1}...${HEAD2}`) {
      return json({
        status: "ahead",
        ahead_by: 1,
        behind_by: 0,
        total_commits: 1,
        merge_base_commit: { sha: HEAD1 },
        commits: [],
        files: [{ filename: "src/cart/discount.ts", status: "modified", additions: 2, deletions: 1, changes: 3, sha: "blob-d", patch: DISCOUNT_PATCH }],
      });
    }
    if (/^\/issues\/\d+\/comments$/.test(path) && method === "POST") {
      const id = ++nextId;
      return json(
        { id, node_id: `IC_${id}`, body: body.body, user: { login: "prunae[bot]", type: "Bot" }, html_url: "https://github.com/x", created_at: "2026-12-02T00:00:00Z", updated_at: "2026-12-02T00:00:00Z" },
        201,
      );
    }
    const replies = /^\/pulls\/\d+\/comments\/(\d+)\/replies$/.exec(path);
    if (replies && method === "POST") {
      const id = ++nextId;
      return json(
        { id, node_id: `RC_${id}`, body: body.body, path: "src/cart/total.ts", in_reply_to_id: Number(replies[1]), user: { login: "prunae[bot]", type: "Bot" }, html_url: "https://github.com/x", created_at: "2026-12-02T00:00:00Z" },
        201,
      );
    }
    if (/\/reactions$/.test(path) && method === "POST") {
      return json({ id: ++nextId, content: body.content }, 201);
    }
    return json({ message: `unexpected ${method} ${url.pathname}` }, 404);
  };
  return {
    calls,
    fetch,
    of: (method: string, pattern: RegExp) => calls.filter((c) => c.method === method && pattern.test(c.path)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// A scripted LLM provider
// ---------------------------------------------------------------------------------------------------------------

const USAGE = { prompt_tokens: 800, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 30 } };

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textAnswer(text: string): Response {
  return sse([
    { id: "c", model: MODEL, choices: [{ index: 0, delta: { role: "assistant", content: text } }] },
    { id: "c", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: USAGE },
  ]);
}

function toolCalls(calls: { name: string; args: unknown }[]): Response {
  return sse([
    {
      id: "c",
      model: MODEL,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: calls.map((c, i) => ({ index: i, id: `call_${i}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })),
          },
        },
      ],
    },
    { id: "c", model: MODEL, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: USAGE },
  ]);
}

interface LlmCall {
  url: string;
  kind: "chat1" | "chat2" | "verify" | "other";
  body: any;
  system: string;
  user: string;
}

function fakeLlm(script: (call: LlmCall) => Response) {
  const calls: LlmCall[] = [];
  const fetch: FetchLike = async (_input, init) => {
    const body = JSON.parse(String(init.body));
    const messages = body.messages as { role: string; content: string | null }[];
    const system = messages[0]?.content ?? "";
    const user = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";
    const kind: LlmCall["kind"] =
      system === CHAT_SYSTEM_PROMPT ? (messages.some((m) => m.role === "tool") ? "chat2" : "chat1") : system === VERIFY_SYSTEM_PROMPT ? "verify" : "other";
    const call = { kind, body, system, user, url: String(_input) };
    calls.push(call);
    return script(call);
  };
  return { calls, fetch };
}

// ---------------------------------------------------------------------------------------------------------------
// Org setup
// ---------------------------------------------------------------------------------------------------------------

function repoPayload(id: number, fullName: string) {
  return { id, node_id: `R_${id}`, name: fullName.split("/")[1], full_name: fullName, private: false, default_branch: "main" };
}

async function setupOrg(login: string, installationId: number, githubRepoId: number, repo: string, script: (call: LlmCall) => Response) {
  const fullName = `${login}/${repo}`;
  await deliver("installation", {
    action: "created",
    installation: { id: installationId, account: { login, id: installationId, type: "Organization" }, suspended_at: null },
    repositories: [repoPayload(githubRepoId, fullName)],
    sender: { login: "admin", type: "User" },
  });
  const shard = `org:${login.toLowerCase()}`;
  const repoRow = (await ok("query", "repos:list", {}, shard)).find((r: any) => r.githubRepoId === githubRepoId);
  const endpointId = await ok("mutation", "endpoints:create", { name: "chat-llm", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 8 }, shard);
  await run("reviews:configurePipeline", { repoId: repoRow._id, endpointId, reviewModel: MODEL }, shard);
  const github = fakeGitHub(login.toLowerCase(), repo);
  const llm = fakeLlm(script);
  setReviewRuntime({
    github: () => new GitHubClient({ auth: { token: "ghs_chattoken0123456789abcdef" }, fetch: github.fetch, sleep: async () => undefined }),
    llmFetch: llm.fetch,
  });
  return { shard, repoId: repoRow._id as string, endpointId: endpointId as string, github, llm, fullName, installationId, githubRepoId, owner: login, repo };
}

type Org = Awaited<ReturnType<typeof setupOrg>>;

function issueComment(org: Org, prNumber: number, id: number, body: string, user = "dev") {
  return {
    action: "created",
    issue: { number: prNumber, title: "Cart discounts", pull_request: { url: "https://api.github.com/x" } },
    comment: { id, body, user: { login: user, type: "User" } },
    repository: repoPayload(org.githubRepoId, org.fullName),
    installation: { id: org.installationId },
    sender: { login: user, type: "User" },
  };
}

function threadReply(org: Org, prNumber: number, id: number, inReplyToId: number, body: string, path = "src/cart/total.ts", user = "dev") {
  return {
    action: "created",
    comment: { id, in_reply_to_id: inReplyToId, body, path, user: { login: user, type: "User" } },
    pull_request: { number: prNumber, title: "Cart discounts", draft: false, user: { login: "dev" }, head: { sha: HEAD2 }, base: { sha: BASE_SHA } },
    repository: repoPayload(org.githubRepoId, org.fullName),
    installation: { id: org.installationId },
    sender: { login: user, type: "User" },
  };
}

async function seedFinding(org: Org, prNumber: number, finding: { path: string; line: number; githubCommentId: number; title: string }) {
  const now = Date.now();
  const reviewId = await insert(org.shard, "reviews", {
    repoId: org.repoId,
    prNumber,
    prTitle: "Cart discounts",
    prAuthor: "dev",
    baseSha: BASE_SHA,
    headSha: HEAD1,
    trigger: "manual",
    status: "completed",
    verdict: "request_changes",
    filesChanged: 2,
    filesReviewed: 2,
    filesSkipped: 0,
    findingsPosted: 1,
    totalInputTokens: 0,
    totalCachedTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    startedAt: now - 60_000,
    completedAt: now - 30_000,
  });
  const findingId = await insert(org.shard, "findings", {
    reviewId,
    repoId: org.repoId,
    prNumber,
    path: finding.path,
    line: finding.line,
    severity: "high",
    category: "correctness",
    confidence: 0.9,
    title: finding.title,
    body: "A stacked discount code makes the cart total negative.",
    status: "posted",
    githubCommentId: finding.githubCommentId,
    createdAt: now - 30_000,
  });
  return { reviewId, findingId };
}

async function findingRow(org: Org, findingId: string) {
  return (await rows(org.shard, "findings")).find((f) => f._id === findingId);
}

afterEach(() => {
  setReviewRuntime(null);
});

// ---------------------------------------------------------------------------------------------------------------
// #19: @prunae chat
// ---------------------------------------------------------------------------------------------------------------

describe("@prunae PR chat", () => {
  it.each([60_000, 1])("answers on the fallback after quota exhaustion (reset in %i ms)", async (resetMs) => {
    const org = await setupOrg("Checkco" + resetMs, 8027 + resetMs, 88027 + resetMs, "shop", call =>
      call.url.includes("/spare/") ? textAnswer("spare answered") : new Response(
        JSON.stringify({ error: { type: "insufficient_quota", message: "5-hour usage limit reached" } }),
        { status: 429, headers: { "content-type": "application/json", "retry-after-ms": String(resetMs) } },
      ),
    );
    // The short reset expires between marking the endpoint and selecting a fallback.
    let clock = Date.now();
    setReviewRuntime({ ...getReviewRuntime(), now: () => (clock += 5) });
    const spare = await ok("mutation", "endpoints:create", {
      name: "spare", provider: "opendesign", baseUrl: LLM_HOST + "/spare", secretRef: "", maxConcurrency: 2,
    }, org.shard);
    await ok("mutation", "endpoints:update", { endpointId: org.endpointId, fallbackEndpointId: spare }, org.shard);
    const sent = await ok("mutation", "chat:sendMessage", { repoFullName: org.fullName, prNumber: 9, text: "question" }, org.shard);
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: sent.threadId }, org.shard), answered);
    expect(thread.messages.at(-1).status).toBe("done");
    expect(org.llm.calls.map(call => call.url.includes("/spare/"))).toEqual([false, true]);
    const primary = await ok("query", "endpoints:get", { endpointId: org.endpointId }, org.shard);
    expect(primary.exhaustedUntil > clock).toBe(resetMs === 60_000);
  });


  it("answers a mention with repository lookups on the chat lane, posts the reply and reacts 👀 / 🚀", async () => {
    const org = await setupOrg("Chatco", 7001, 70_001, "shop", (call) => {
      if (call.kind === "chat1") {
        return toolCalls([
          { name: "read_file", args: { path: "src/cart/discount.ts" } },
          { name: "list_files", args: { directory: "src/cart" } },
          { name: "get_pr_diff", args: {} },
        ]);
      }
      if (call.kind === "chat2") return textAnswer("The discount is clamped in `src/cart/discount.ts:4` with `Math.max(0, …)`.");
      return textAnswer("unexpected");
    });

    const mention = await deliver("issue_comment", issueComment(org, 9, 55_501, "@prunae where is the discount applied?"));
    expect(mention.status).toBe(202);
    expect(mention.body.dispatch).toMatchObject({
      kind: "chat",
      seam: "chat:handleComment",
      status: "queued",
      mode: "chat",
      lane: "chat",
      priority: 10,
    });
    const { threadId, workId } = mention.body.dispatch;
    expect(typeof workId).toBe("string");

    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId }, org.shard), answered);
    const answer = thread.messages.at(-1);
    expect(thread).toMatchObject({ repoFullName: "chatco/shop", prNumber: 9, prTitle: "Cart discounts", origin: "github", githubSource: "issue_comment" });
    expect(thread.messages[0]).toMatchObject({ role: "user", author: "dev", githubCommentId: 55_501 });
    expect(answer).toMatchObject({ role: "assistant", status: "done", kind: "chat" });
    expect(answer.text).toContain("src/cart/discount.ts:4");
    expect(answer.citations.map((c: any) => c.tool)).toEqual(["read_file", "list_files", "get_pr_diff"]);
    expect(answer.citations[0].label).toMatch(/^src\/cart\/discount\.ts:1–5$/);

    // Turn 1 offered the deterministic lookup tools; Turn 2 got their results and no more tool calls.
    const [turn1, turn2] = org.llm.calls;
    expect(turn1!.kind).toBe("chat1");
    expect(turn1!.body.tools.map((t: any) => t.function.name)).toEqual(["read_file", "search_files", "list_files", "get_pr_diff", "get_finding"]);
    expect(turn1!.user).toContain("where is the discount applied?");
    expect(turn2!.kind).toBe("chat2");
    const toolResults = turn2!.body.messages.filter((m: any) => m.role === "tool").map((m: any) => m.content);
    expect(toolResults[0]).toContain("Math.max(0, amount - amount * pct)");
    expect(toolResults[1]).toContain("src/cart/total.ts");
    expect(toolResults[2]).toContain("### src/cart/discount.ts (modified, +2 -1)");

    // GitHub: 👀 on the comment, the reply in the PR conversation, then 🚀.
    await waitFor(async () => org.github.of("POST", /reactions$/).length, (n) => n >= 2);
    const reactions = org.github.of("POST", /\/issues\/comments\/55501\/reactions$/).map((c) => c.body.content);
    expect(reactions).toEqual(["eyes", "rocket"]);
    const posted = org.github.of("POST", /\/issues\/9\/comments$/);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body.body).toMatch(/^@dev The discount is clamped/);
    const replied = await waitFor(() => ok("query", "chat:getThread", { threadId }, org.shard), (t) => t.messages.at(-1).githubCommentId !== undefined);
    expect(replied.messages.at(-1).githubCommentId).toBeGreaterThan(90_000);

    // Both calls are in the usage ledger under the chat stage; the lane item finished.
    const ledger = (await rows(org.shard, "usageLedger")).filter((r) => r.stage === "chat");
    expect(ledger).toHaveLength(2);
    expect(ledger[0]).toMatchObject({ model: MODEL, inputTokens: 800, outputTokens: 120 });
    const status = await waitFor(() => ok("query", "llm:workStatus", { workId }, org.shard), (s) => s?.state === "finished");
    expect(status.result.kind).toBe("success");
    expect(status.result.returnValue).toMatchObject({ status: "done", posted: true, lookups: 3, priority: 10 });

    // The dashboard sees the same thread.
    const threads = await ok("query", "chat:listThreads", {}, org.shard);
    expect(threads.find((t: any) => t._id === threadId).messages).toHaveLength(2);

    // A redelivered comment is not answered twice.
    const again = await deliver("issue_comment", issueComment(org, 9, 55_501, "@prunae where is the discount applied?"));
    expect(again.body.dispatch).toMatchObject({ status: "duplicate", threadId });
  });

  it("keeps raw provider tool calls out of stored answers and GitHub replies", async () => {
    const org = await setupOrg("Markupco", 7017, 70_017, "shop", () =>
      textAnswer('<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="search_files">'),
    );
    const mention = await deliver("issue_comment", issueComment(org, 9, 55_517, "@prunae where is the total?"));
    const { threadId } = mention.body.dispatch;
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId }, org.shard), answered);
    const answer = thread.messages.at(-1).text;
    expect(answer).toContain("Please retry");
    expect(answer).not.toMatch(/DSML|search_files/);
    const posted = await waitFor(async () => org.github.of("POST", /\/issues\/9\/comments$/), (items) => items.length > 0);
    expect(posted[0]!.body.body).toBe(`@dev ${answer}`);
  });

  it("answers on DeepSeek without thinking and uses the org chat role's model", async () => {
    const org = await setupOrg("Rolechatco", 7091, 70_091, "shop", () => textAnswer("Totals live in `src/cart/total.ts:3`."));
    await ok(
      "mutation",
      "endpoints:setModelRoles",
      { roles: [{ role: "chat", endpointId: org.endpointId, model: "deepseek-v4.1-flash-eco", reasoning: "high" }] },
      org.shard,
    );
    const mention = await deliver("issue_comment", issueComment(org, 9, 55_519, "@prunae where is the total?"));
    await waitFor(() => ok("query", "chat:getThread", { threadId: mention.body.dispatch.threadId }, org.shard), answered);
    const first = org.llm.calls[0]!.body;
    expect(first.model).toBe("deepseek-v4.1-flash-eco");
    // DeepSeek's thinking never converges on an open-ended answer: even a pinned level is sent as no thinking.
    expect(first.reasoning_effort).toBe("none");
  });

  it("ignores a chat role whose endpoint is disabled instead of sending its model to the repository endpoint", async () => {
    const org = await setupOrg("Offroleco", 7093, 70_093, "shop", () => textAnswer("Totals live in `src/cart/total.ts:3`."));
    const other = await ok("mutation", "endpoints:create", { name: "other-llm", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 8 }, org.shard);
    await ok("mutation", "endpoints:setModelRoles", { roles: [{ role: "chat", endpointId: other, model: "other-model", reasoning: "auto" }] }, org.shard);
    await ok("mutation", "endpoints:update", { endpointId: other, enabled: false }, org.shard);
    const mention = await deliver("issue_comment", issueComment(org, 9, 55_520, "@prunae where is the total?"));
    await waitFor(() => ok("query", "chat:getThread", { threadId: mention.body.dispatch.threadId }, org.shard), answered);
    expect(org.llm.calls[0]!.body.model).toBe(MODEL);
  });

  it("asks a mention to retry, without posting tool markup, when the model never answers", async () => {
    const org = await setupOrg("Emptyco", 7092, 70_092, "shop", () => textAnswer(""));
    const mention = await deliver("issue_comment", issueComment(org, 9, 55_518, "@prunae where is the total?"));
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: mention.body.dispatch.threadId }, org.shard), answered);
    const last = thread.messages.at(-1);
    expect(last.status).toBe("error");
    expect(last.text).toContain("Please retry");
    // The direct answer was retried once before giving up.
    expect(org.llm.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("records what an answer cut off mid-stream used, once per call", async () => {
    const org = await setupOrg("Cutco", 7094, 70_094, "shop", () =>
      new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "x".repeat(4_000) } }] })}\n\n`, { headers: { "content-type": "text/event-stream" } }));
    const sent = await ok("mutation", "chat:sendMessage", { repoFullName: "Cutco/shop", prNumber: 9, text: "Where are totals computed?" }, org.shard);
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: sent.threadId }, org.shard), answered);
    expect(thread.messages.at(-1).status).toBe("error");
    const [{ fiveHour }] = await ok("query", "usage:summaryByEndpoint", { endpointId: org.endpointId }, org.shard);
    expect(org.llm.calls.length).toBeGreaterThan(0);
    expect(fiveHour).toMatchObject({ calls: org.llm.calls.length, outputTokens: 1_000 * org.llm.calls.length });
  });

  it("answers dashboard messages in the same thread model (chat:sendMessage)", async () => {
    const org = await setupOrg("Dashco", 7002, 70_002, "shop", (call) =>
      call.kind === "chat1" ? textAnswer("Totals are computed in `src/cart/total.ts:3`.") : textAnswer("unexpected"),
    );
    const sent = await ok("mutation", "chat:sendMessage", { repoFullName: "Dashco/shop", prNumber: 9, text: "Where are totals computed?" }, org.shard);
    expect(sent.threadId).toBeTruthy();
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: sent.threadId }, org.shard), answered);
    expect(thread).toMatchObject({ origin: "dashboard", prNumber: 9 });
    expect(thread.messages[1].triggerMessageId).toBe(thread.messages[0]._id);
    expect(thread.messages.map((m: any) => [m.role, m.status])).toEqual([
      ["user", "done"],
      ["assistant", "done"],
    ]);
    expect(thread.messages[1].text).toContain("src/cart/total.ts:3");
    // Dashboard threads never post to GitHub.
    expect(org.github.of("POST", /comments$/)).toHaveLength(0);

    const follow = await ok("mutation", "chat:sendMessage", { threadId: sent.threadId, repoFullName: "dashco/shop", prNumber: 9, text: "And discounts?" }, org.shard);
    expect(follow.threadId).toBe(sent.threadId);
    const continued = await waitFor(() => ok("query", "chat:getThread", { threadId: sent.threadId }, org.shard), (t) => t.messages.length === 4 && answered(t));
    // History is replayed to the model.
    const last = org.llm.calls.at(-1)!;
    expect(last.body.messages.map((m: any) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(continued.messages[3].status).toBe("done");

    const tooLong = await SELF.fetch(`${BASE}/api/mutation`, {
      method: "POST",
      headers: userOf(org.shard),
      body: JSON.stringify({ fn: "chat:sendMessage", args: { repoFullName: "dashco/shop", prNumber: 9, text: "x".repeat(4_001) }, shard: org.shard }),
    });
    expect(tooLong.status).toBeGreaterThanOrEqual(400);
  });

  it("@prunae ignore mutes automatic reviews of the PR (synchronize is skipped) and posts a notice", async () => {
    const org = await setupOrg("Mutco", 7003, 70_003, "shop", () => textAnswer("unused"));
    const ignore = await deliver("issue_comment", issueComment(org, 21, 55_601, "@prunae ignore: generated migration"));
    expect(ignore.body.dispatch).toMatchObject({ kind: "chat", status: "pr_ignored", mode: "notice" });

    const settings = (await rows(org.shard, "pullRequestSettings")).filter((s) => s.prNumber === 21);
    expect(settings).toHaveLength(1);
    expect(settings[0]).toMatchObject({ ignored: true, ignoredBy: "dev", ignoredReason: "generated migration" });

    const sync = await deliver("pull_request", {
      action: "synchronize",
      number: 21,
      pull_request: {
        number: 21,
        title: "Migration",
        state: "open",
        draft: false,
        user: { login: "dev", type: "User" },
        head: { ref: "feat", sha: "3333333333333333333333333333333333333333" },
        base: { ref: "main", sha: BASE_SHA },
      },
      repository: repoPayload(org.githubRepoId, org.fullName),
      installation: { id: org.installationId },
      sender: { login: "dev", type: "User" },
    });
    expect(sync.body.dispatch).toMatchObject({ kind: "review", status: "skipped", reason: "pr_ignored", prNumber: 21 });
    expect((await rows(org.shard, "reviews")).filter((r) => r.prNumber === 21)).toHaveLength(0);

    // The acknowledgement is posted without any LLM call.
    await waitFor(async () => org.github.of("POST", /\/issues\/21\/comments$/).length, (n) => n === 1);
    expect(org.github.of("POST", /\/issues\/21\/comments$/)[0]!.body.body).toContain("skip automatic reviews");
    await waitFor(async () => org.github.of("POST", /\/issues\/comments\/55601\/reactions$/).length, (n) => n === 2);
    for (const [id, command] of [[55602, "help"], [55603, "resume"]] as const) {
      const notice = await deliver("issue_comment", issueComment(org, 21, id, "@prunae " + command));
      expect(notice.body.dispatch.mode).toBe("notice");
    }
    expect((await rows(org.shard, "pullRequestSettings")).find(s => s.prNumber === 21)?.ignored).toBe(false);
    expect(org.llm.calls).toHaveLength(0);
  });
});

describe("write access", () => {
  it.each([["visitor", "Only people with write access"], ["flaky", "couldn't check your write access"]])("refuses ignore and resume from %s and says why", async (user, reply) => {
    const seq = user === "flaky" ? 1 : 0;
    const org = await setupOrg(`Guard${user}`, 7031 + seq, 70_031 + seq, "shop", () => textAnswer("unused"));
    const root = 7_501 + seq * 100;
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/total.ts", line: 4, githubCommentId: root, title: "Cart total can go negative" });

    const dismiss = await deliver("pull_request_review_comment", threadReply(org, 9, root + 1, root, "@prunae ignore not a problem", undefined, user));
    expect(dismiss.body.dispatch).toMatchObject({ kind: "chat", status: "permission_denied", mode: "notice" });
    const mute = await deliver("issue_comment", issueComment(org, 9, root + 2, "@prunae ignore", user));
    expect(mute.body.dispatch.status).toBe("permission_denied");
    expect(await findingRow(org, findingId)).toMatchObject({ status: "posted" });
    expect((await findingRow(org, findingId)).feedback).toBeUndefined();
    expect(await rows(org.shard, "rejectedFindings")).toHaveLength(0);
    expect(await rows(org.shard, "pullRequestSettings")).toHaveLength(0);

    // Someone who may write mutes the PR; the others cannot unmute it.
    expect((await deliver("issue_comment", issueComment(org, 9, root + 3, "@prunae ignore"))).body.dispatch.status).toBe("pr_ignored");
    expect((await deliver("issue_comment", issueComment(org, 9, root + 4, "@prunae resume", user))).body.dispatch.status).toBe("permission_denied");
    expect(await rows(org.shard, "pullRequestSettings")).toMatchObject([{ ignored: true, ignoredBy: "dev" }]);

    const inThread = new RegExp(`/pulls/9/comments/${root}/replies$`);
    await waitFor(async () => org.github.of("POST", inThread).length, (n) => n === 1);
    expect(org.github.of("POST", inThread)[0]!.body.body).toContain(reply);
  });

  it("discusses a dispute from someone without write access but keeps the finding", async () => {
    const org = await setupOrg("Outsideco", 7033, 70_033, "shop", () =>
      toolCalls([{ name: "submit_verdict", args: { verdict: "fixed", explanation: "src/cart/total.ts:4 uses an initial zero for the sum." } }]));
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/total.ts", line: 4, githubCommentId: 7701, title: "Empty input crashes reduce" });
    const reply = await deliver("pull_request_review_comment", threadReply(org, 9, 7702, 7701, "False positive: reduce uses an initial zero.", undefined, "visitor"));
    expect(reply.body.dispatch).toMatchObject({ status: "queued", mode: "verification" });
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: reply.body.dispatch.threadId }, org.shard), answered);
    expect(thread.messages.at(-1).text).toContain("uses an initial zero");
    expect(thread.messages.at(-1).text).toContain("only someone with write access can dismiss a finding");
    expect(thread.messages.at(-1).verdict).toBeUndefined();
    const finding = await findingRow(org, findingId);
    expect(finding.status).toBe("posted");
    expect(finding.verification).toBeUndefined();
    expect(await rows(org.shard, "rejectedFindings")).toHaveLength(0);
    expect(await rows(org.shard, "learnedRules")).toHaveLength(0);
    expect(org.github.of("POST", /\/graphql$/)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// #20: thread evidence parsing and windows (pure)
// ---------------------------------------------------------------------------------------------------------------

describe("thread evidence", () => {
  const known = ["src/cart/total.ts", "src/cart/discount.ts", "src/huge/generated.ts"];

  it("parses path and line references, never timestamps, ratios or columns", () => {
    expect(
      parseReferences(
        "Fixed in src/cart/discount.ts:4 and src/cart/total.ts:3-5 — pushed at 12:34, ratio 3:1 now, also see foo.ts:10:5.",
        { knownPaths: known },
      ),
    ).toEqual([
      { path: "src/cart/discount.ts", line: 4 },
      { path: "src/cart/total.ts", line: 3, endLine: 5 },
      { path: "foo.ts", line: 10 },
    ]);
    expect(parseReferences("meeting at 12:34 and 09:15:30, odds 3:1, version 1.2.3", { knownPaths: known })).toEqual([]);
    expect(parseReferences("see `src/cart/total.ts#L2-L4` and discount.ts (line 3)", { knownPaths: known })).toEqual([
      { path: "src/cart/total.ts", line: 2, endLine: 4 },
      { path: "src/cart/discount.ts", line: 3 },
    ]);
    expect(parseReferences("Guarded on line 4 now (lines 7-9 too)", { defaultPath: "src/cart/total.ts" })).toEqual([
      { path: "src/cart/total.ts", line: 4 },
      { path: "src/cart/total.ts", line: 7, endLine: 9 },
    ]);
    expect(
      parseReferences("Docs at https://example.com/src/a.ts:12, ping me@corp.io, Node.js e.g. works", { knownPaths: known }),
    ).toEqual([]);
    expect(parseReferences("```\nsrc/cart/total.ts:99\n```\n> src/cart/total.ts:98\nnothing else", { knownPaths: known })).toEqual([]);
  });

  it("distinguishes an affirmative answer from a question about a false positive", () => {
    expect(classifyReplyFeedback("Is it a false positive? Yes, the input is validated upstream.")).toBe("dismiss");
    expect(classifyReplyFeedback("Isso é falso positivo? Sim, a validação acontece antes.")).toBe("dismiss");
    expect(classifyReplyFeedback("Is this a false positive? No, it is a real bug.")).toBeNull();
    expect(classifyReplyFeedback("É falso positivo? Sim?")).toBeNull();
    expect(classifyReplyFeedback("Is it a false positive? Can you check?")).toBeNull();
  });

  it("keeps negation in the clause it qualifies", () => {
    for (const reply of [
      "Not a regression in this PR so this is intentional",
      "We did not change it but this is expected behavior",
      "I don't see a regression and this is by design",
      "Não mudou nesta versão então isso é por design",
      "Não concordo mas isso é falso positivo",
      "Não mudou e isso é comportamento esperado",
    ]) {
      expect(classifyReplyFeedback(reply), reply).toBe("dismiss");
    }
    expect(classifyReplyFeedback("This is not so obviously intentional")).toBeNull();
    expect(classifyReplyFeedback("nao e falso positivo")).toBeNull();
    expect(classifyReplyFeedback("We checked again but this is not intentional")).toBeNull();
  });

  it("maps fix patches to changed lines and classifies replies", () => {
    expect(changedLines(DISCOUNT_PATCH)).toEqual([3, 4]);
    expect(changedLines(null)).toEqual([]);
    expect(claimsFix("Já corrigi")).toBe(true);
    expect(claimsFix("Ainda não corrigi")).toBe(false);
    expect(classifyReplyFeedback("Já valida no chamador")).toBe("dismiss");
    expect(claimsFix("Fixed in the latest push, thanks!")).toBe(true);
    expect(claimsFix("Done — guard added upstream")).toBe(true);
    expect(claimsFix("This is not fixed yet")).toBe(false);
    expect(claimsFix("Why is this a problem?")).toBe(false);
    for (const reply of [
      "This is not intentional", "Is it a false positive?", "Não é por design", "Não é o comportamento esperado",
      "I don't think this is a false positive", "I’m not sure this is actually a false positive",
      "I don’t believe this was intentional", "Não acho que isso seja um falso positivo",
    ]) {
      expect(classifyReplyFeedback(reply)).toBeNull();
    }
    expect(classifyReplyFeedback("I don't agree. This is a false positive.")).toBe("dismiss");
    expect(classifyReplyFeedback("This is a false positive, the input is validated upstream")).toBe("dismiss");
    expect(classifyReplyFeedback("The caller already validates this, right?")).toBe("dismiss");
    expect(classifyReplyFeedback("Isso é falso positivo?")).toBeNull();
    expect(classifyReplyFeedback("Falso positivo. Pode conferir no chamador?")).toBe("dismiss");
    expect(classifyReplyFeedback("Intentional: we prefer early returns here")).toBe("dismiss");
    expect(classifyReplyFeedback("Good catch, fixing")).toBeNull();
  });

  it("keeps every referenced file's window beside an oversized mention, within the budget", () => {
    const windows = buildEvidenceWindows(
      [
        { path: "src/cart/total.ts", text: TOTAL_TS, anchors: [4], roles: ["finding"] },
        { path: "src/huge/generated.ts", text: GENERATED_TS, anchors: [100, 1_500, 2_900], roles: ["mentioned"] },
        { path: "src/cart/discount.ts", text: DISCOUNT_TS, anchors: [4], roles: ["fix"] },
      ],
      { maxTokens: 1_500 },
    );
    expect(windows.map((w) => [w.path, w.status])).toEqual([
      ["src/cart/total.ts", "ok"],
      ["src/huge/generated.ts", "ok"],
      ["src/cart/discount.ts", "ok"],
    ]);
    const [total, huge, discount] = windows;
    // The small files are shown whole; the huge one is cut down to the lines nearest its anchors.
    expect(total!.truncated).toBe(false);
    expect(discount!.truncated).toBe(false);
    expect(discount!.text).toContain("Math.max(0, amount - amount * pct)");
    expect(huge!.truncated).toBe(true);
    expect(huge!.ranges.length).toBeGreaterThanOrEqual(1);
    expect(huge!.text).toContain("GENERATED_CONSTANT_99 ");
    expect(windows.reduce((n, w) => n + w.tokens, 0)).toBeLessThanOrEqual(1_650);
    expect(hasReadableEvidence(windows)).toBe(true);
  });

  it("retains a cited range even when earlier changes exceed the evidence budget", () => {
    const text = Array.from({ length: 900 }, (_, i) => `const value${i} = 1234567;`).join("\n");
    const changes = Array.from({ length: 400 }, (_, i) => i + 1);
    const [window] = buildEvidenceWindows(
      [{ path: "large.ts", text, roles: ["finding", "mentioned", "fix"], anchors: [867, 883, 884, 885, ...changes] }],
      { maxTokens: 200 },
    );
    expect(window!.truncated).toBe(true);
    expect(window!.text).toContain("867 |");
    expect(window!.ranges.some((r) => r.startLine <= 883 && r.endLine >= 885)).toBe(true);
  });

  it("never resolves on empty or missing reads", () => {
    const windows = buildEvidenceWindows([
      { path: "src/cart/total.ts", text: "", anchors: [4], roles: ["finding"] },
      { path: "src/cart/gone.ts", text: null, anchors: [1], roles: ["mentioned"], missingReason: "missing" },
    ]);
    expect(windows.map((w) => w.status)).toEqual(["empty", "missing"]);
    expect(hasReadableEvidence(windows)).toBe(false);
    const fixed = { verdict: "fixed" as const, explanation: "Looks fixed." };
    expect(guardVerdict(fixed, { findingPath: "src/cart/total.ts", windows })).toMatchObject({ verdict: "unverifiable", guarded: true });
    const readable = buildEvidenceWindows([{ path: "ok.ts", text: "let x = 1", anchors: [1], roles: ["finding"] }]);
    expect(guardVerdict(fixed, { findingPath: "ok.ts", windows: readable, references: [{ path: "missing.ts" }] }).guarded).toBe(true);
    expect(guardVerdict(fixed, { findingPath: "ok.ts", windows: readable, references: [{ path: "ok.ts", line: 100 }] }).guarded).toBe(true);
    // A fix that deletes the file may resolve it.
    expect(guardVerdict(fixed, { findingPath: "src/cart/total.ts", windows, deletedPaths: new Set(["src/cart/total.ts"]) })).toMatchObject({
      verdict: "fixed",
      guarded: false,
    });
    expect(parseVerdict([], "garbage").verdict).toBe("unverifiable");
    expect(parseVerdict([], '<||DSML|| calls>{"verdict":"fixed"}</||DSML|| calls>').verdict).toBe("unverifiable");
    expect(parseVerdict([{ id: "1", name: "submit_verdict", arguments: '{"verdict":"Still open","explanation":"x"}' }], "").verdict).toBe("still_open");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// #20: whole-fix verification end to end
// ---------------------------------------------------------------------------------------------------------------

describe("whole-fix thread verification", () => {
  it("resolves a finding (and its GitHub thread) only when the cross-file evidence proves the fix", async () => {
    let verdicts = ["still_open", "fixed", "fixed"];
    const org = await setupOrg("Fixco", 7004, 70_004, "shop", (call) => {
      if (call.kind !== "verify") return textAnswer("unexpected");
      const verdict = verdicts[0] ?? "unverifiable";
      verdicts = verdicts.slice(1);
      return toolCalls([
        {
          name: "submit_verdict",
          args:
            verdict === "still_open"
              ? { verdict, explanation: "applyDiscount can still return a negative total.", remaining: "Clamp the result." }
              : { verdict, explanation: "src/cart/discount.ts:4 clamps the total with Math.max(0, …), so cartTotal can no longer be negative." },
        },
      ]);
    });
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/total.ts", line: 4, githubCommentId: 7001, title: "Cart total can go negative" });

    // 1. The model says it is still open: the finding stays open and the reply explains what remains.
    const first = await deliver("pull_request_review_comment", threadReply(org, 9, 7002, 7001, "Fixed, see src/cart/discount.ts:4"));
    expect(first.body.dispatch).toMatchObject({ kind: "chat", status: "queued", mode: "verification", lane: "chat", priority: 10 });
    const t1 = await waitFor(() => ok("query", "chat:getThread", { threadId: first.body.dispatch.threadId }, org.shard), answered);
    expect(t1.messages.at(-1)).toMatchObject({ kind: "verification", verdict: "still_open", status: "done" });
    expect(t1.messages.at(-1).text).toContain("What remains");
    expect(await findingRow(org, findingId)).toMatchObject({ status: "posted", verification: "still_open" });

    // The verification saw the whole fix: the finding's file, the mentioned file and the fix diff.
    const verify = org.llm.calls.find((c) => c.kind === "verify")!;
    expect(verify.user).toContain("src/cart/total.ts (finding)");
    expect(verify.user).toMatch(/src\/cart\/discount\.ts \((mentioned, fix|fix, mentioned)\)/);
    expect(verify.user).toContain("Math.max(0, amount - amount * pct)");
    expect(verify.user).toContain("<fix_diff from=\"111111111111\" to=\"222222222222\">");
    expect(verify.body.tool_choice).toMatchObject({ function: { name: "submit_verdict" } });

    await waitFor(async () => org.github.of("POST", /\/pulls\/9\/comments\/7001\/replies$/).length, (n) => n === 1);
    expect(org.github.of("POST", /\/graphql$/).filter((c) => String(c.body.query).includes("resolveReviewThread"))).toHaveLength(0);

    // 2. The evidence proves it: the finding is resolved and its GitHub thread is resolved.
    const second = await deliver("pull_request_review_comment", threadReply(org, 9, 7003, 7001, "Done — the clamp in discount.ts lines 3-4 covers it"));
    expect(second.body.dispatch.threadId).toBe(first.body.dispatch.threadId);
    const t2 = await waitFor(
      () => ok("query", "chat:getThread", { threadId: first.body.dispatch.threadId }, org.shard),
      (t) => t.messages.length === 4 && answered(t),
    );
    expect(t2.messages.at(-1)).toMatchObject({ verdict: "fixed", status: "done" });
    expect(t2.messages.at(-1).text).toContain("Verified fixed");
    expect(t2.messages.at(-1).citations.map((c: any) => c.label.split(":")[0])).toEqual(["src/cart/total.ts", "src/cart/discount.ts"]);
    expect(await findingRow(org, findingId)).toMatchObject({ status: "resolved", verification: "fixed" });
    const resolves = await waitFor(
      async () => org.github.of("POST", /\/graphql$/).filter((c) => String(c.body.query).includes("resolveReviewThread")),
      (r) => r.length === 1,
    );
    expect(resolves[0]!.body.variables).toEqual({ threadId: "PRRT_total" });
    const ledger = (await rows(org.shard, "usageLedger")).filter((r) => r.stage === "thread_reply");
    expect(ledger).toHaveLength(2);
  });

  it("keeps the thread open when the finding's file cannot be read, even if the model says fixed", async () => {
    const org = await setupOrg("Safeco", 7005, 70_005, "shop", (call) =>
      call.kind === "verify" ? toolCalls([{ name: "submit_verdict", args: { verdict: "fixed", explanation: "Trust me." } }]) : textAnswer("unexpected"),
    );
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/missing.ts", line: 4, githubCommentId: 7101, title: "Missing guard" });
    const reply = await deliver("pull_request_review_comment", threadReply(org, 9, 7102, 7101, "fixed", "src/cart/missing.ts"));
    expect(reply.body.dispatch.mode).toBe("verification");
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: reply.body.dispatch.threadId }, org.shard), answered);
    expect(thread.messages.at(-1)).toMatchObject({ verdict: "unverifiable", status: "done" });
    expect(thread.messages.at(-1).text).toContain("Could not verify");
    expect(await findingRow(org, findingId)).toMatchObject({ status: "posted", verification: "unverifiable" });
    await waitFor(async () => org.github.of("POST", /\/pulls\/9\/comments\/7101\/replies$/).length, (n) => n === 1);
    expect(org.github.of("POST", /\/graphql$/).filter((c) => String(c.body.query).includes("resolveReviewThread"))).toHaveLength(0);
  });

  it("reads a verdict the provider streamed as DSML text", async () => {
    const org = await setupOrg("Dsmlco", 7019, 70_019, "shop", (call) =>
      call.kind === "verify"
        ? textAnswer([
            "<｜｜DSML｜｜ calls>",
            '<｜｜DSML｜｜ invoke name="submit_verdict">',
            '<｜｜DSML｜｜ parameter name="verdict" string="true">fixed</｜｜DSML｜｜ parameter>',
            '<｜｜DSML｜｜ parameter name="explanation" string="true">src/cart/discount.ts:4 clamps the total with Math.max(0, …), so cartTotal can no longer be negative.</｜｜DSML｜｜ parameter>',
            "</｜｜DSML｜｜ invoke>",
            "</｜｜DSML｜｜ calls>",
          ].join("\n"))
        : textAnswer("unexpected"),
    );
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/total.ts", line: 4, githubCommentId: 7301, title: "Cart total can go negative" });
    const reply = await deliver("pull_request_review_comment", threadReply(org, 9, 7302, 7301, "Done — the clamp in discount.ts lines 3-4 covers it"));
    expect(reply.body.dispatch.mode).toBe("verification");
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: reply.body.dispatch.threadId }, org.shard), answered);
    expect(thread.messages.at(-1)).toMatchObject({ verdict: "fixed", status: "done" });
    expect(thread.messages.at(-1).text).toContain("Verified fixed");
    expect(thread.messages.at(-1).text).not.toMatch(/DSML/);
    expect(await findingRow(org, findingId)).toMatchObject({ status: "resolved", verification: "fixed" });
  });

  it("checks a caller outside the diff at the original revision despite a missing incidental reference", async () => {
    const org = await setupOrg("Callerco", 7018, 70_018, "shop", () =>
      toolCalls([{ name: "submit_verdict", args: { verdict: "fixed", explanation: "src/checkout/caller.ts:2 returns before calling cartTotal." } }]));
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/total.ts", line: 4, githubCommentId: 7221, title: "Empty cart passed to cartTotal" });
    const reply = await deliver("pull_request_review_comment", threadReply(org, 9, 7222, 7221,
      "False positive. See src/checkout/caller.ts:2. The old docs/cart.md is gone."));
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: reply.body.dispatch.threadId }, org.shard), answered);
    const prompt = org.llm.calls.find(c => c.kind === "verify")!.user;
    expect(prompt).toContain(`<evidence head="${HEAD1.slice(0, 12)}">`);
    expect(prompt).toContain("src/checkout/caller.ts (mentioned)");
    expect(prompt).toContain("2 |   if (!items.length) return 0;");
    expect(prompt).toContain("docs/cart.md: missing");
    expect(thread.messages.at(-1).verdict).toBe("fixed");
    expect(await findingRow(org, findingId)).toMatchObject({ status: "dismissed", verification: "fixed" });
  });

  it("rejects a bogus line even when the dispute also cites a valid line in the same readable file", async () => {
    const org = await setupOrg("NoProof", 7016, 70_016, "shop", () =>
      toolCalls([{ name: "submit_verdict", args: { verdict: "fixed", explanation: "src/cart/total.ts:4 sums items. src/cart/total.ts:9000 checks the amount." } }]));
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/total.ts", line: 4, githubCommentId: 7211, title: "Missing check" });
    const reply = await deliver("pull_request_review_comment", threadReply(org, 9, 7212, 7211, "Falso positivo. Já valida no chamador."));
    const thread = await waitFor(() => ok("query", "chat:getThread", { threadId: reply.body.dispatch.threadId }, org.shard), answered);
    const prompt = org.llm.calls.find(c => c.kind === "verify")!.user;
    expect(prompt).toContain("src/cart/total.ts (finding)");
    expect(prompt).toContain("4 |   const subtotal = items.reduce");
    expect(thread.messages.at(-1).text).toContain("Could not verify the cited code in src/cart/total.ts.");
    expect(await findingRow(org, findingId)).toMatchObject({ status: "posted", verification: "unverifiable" });
    expect((await rows(org.shard, "learnedRules")).some(r => r.sourceFindingId === findingId)).toBe(false);
  });

  it("requires a cited counterexample at the original revision before learning", async () => {
    const org = await setupOrg("Fbco", 7006, 70_006, "shop", (call) =>
      call.kind === "verify" ? toolCalls([{ name: "submit_verdict", args: { verdict: "fixed", explanation: "src/cart/total.ts:4 uses an initial zero for the sum." } }]) : textAnswer("x"),
    );
    const { findingId } = await seedFinding(org, 9, { path: "src/cart/total.ts", line: 4, githubCommentId: 7201, title: "Empty input crashes reduce" });
    const reply = await deliver("pull_request_review_comment", threadReply(org, 9, 7202, 7201, "False positive: reduce uses an initial zero."));
    expect(reply.body.dispatch).toMatchObject({ status: "queued", mode: "verification" });
    await waitFor(() => ok("query", "chat:getThread", { threadId: reply.body.dispatch.threadId }, org.shard), answered);
    expect(await findingRow(org, findingId)).toMatchObject({ status: "dismissed", feedback: "dismiss", verification: "fixed" });
    const rules = await ok("query", "rules:list", {}, org.shard);
    expect(rules.filter((r: any) => r.sourceFindingId === findingId)).toHaveLength(1);
    expect(rules.find((r: any) => r.sourceFindingId === findingId)).toMatchObject({ status: "pending", source: "feedback", active: false });
    await waitFor(() => ok("query", "chat:getThread", { threadId: reply.body.dispatch.threadId }, org.shard), answered);
  });
});
