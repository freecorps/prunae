// When a clean review approves its PR: at once, after the required checks pass, or not at all.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ApprovalState } from "../src/github/client.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";
import { manifest } from "./manifest.ts";

const PATH = "src/total.ts";
const DIFF = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`, "@@ -1,3 +1,3 @@", " export function total(n: number) {", "-  return n;", "+  return n + 1;", " }", ""].join("\n");
const [BASE_SHA, HEAD] = ["a".repeat(40), "b".repeat(40)];
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };

async function post(path: string, body: unknown): Promise<any> {
  const result: any = await (await SELF.fetch(`http://prunae.test${path}`, { method: "POST", headers: ADMIN, body: JSON.stringify(body) })).json();
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}

function submitNothing(): Response {
  const chunks = [{ id: "c", model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "submit_review", arguments: '{"summary":"ok","findings":[]}' } }] } }] },
    { id: "c", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }];
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

let seq = 0;

/** A finished clean review, published while GitHub answered `state` about the PR. Later answers come from `gh.state`. */
async function cleanReview(state: ApprovalState, options: { rejectReview?: boolean } = {}) {
  const org = `approval-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const call = (fn: string, args: unknown) => post("/api/_ember/run", { fn, args, shard, as: { subject: "ana", claims: { org } } });
  const insert = async (table: string, doc: Record<string, unknown>): Promise<string> => {
    const value = await post("/api/_ember/data/insert", { shard, table, doc });
    return typeof value === "string" ? value : value.id ?? value._id;
  };
  const endpointId = await insert("llmEndpoints", { name: "llm", provider: "opendesign", baseUrl: "https://llm.test/v1", secretRef: "", maxConcurrency: 4, headroomSlots: 0, costScale: 1, enabled: true, updatedAt: 1 });
  const repoId = await insert("repositories", { githubRepoId: 1, owner: org, name: "app", fullName: `${org}/app`, defaultBranch: "main", enabled: true, autoReview: true, timeBudgetSeconds: 300, reviewModel: "test-model", endpointId, updatedAt: 1 });
  const gh = { state: state as ApprovalState | Error, reviews: [] as { event: string; body: string; commitId: string }[], checkSummary: "" };
  const github = {
    getPullRequest: async () => ({ title: "Totals", body: "", author: { login: "dev" }, changedFiles: 1, head: { sha: HEAD }, base: { sha: BASE_SHA } }),
    getPullRequestDiff: async () => DIFF,
    listPullRequestFiles: async () => manifest(DIFF),
    getRepoTree: async (_o: string, _r: string, sha: string) => ({ sha, truncated: false, entries: [{ path: PATH, type: "blob", sha: "s", size: 60 }] }),
    getFileContent: async (_o: string, _r: string, path: string) => path === PATH
      ? { kind: "text", path, sha: "s", size: 60, text: "export function total(n: number) {\n  return n + 1;\n}\n" } : { kind: "missing", path },
    createCheckRun: async () => ({ id: 1 }),
    updateCheckRun: async (_o: string, _r: string, _id: number, update: any) => { gh.checkSummary = update.output?.summary ?? gh.checkSummary; return { id: 1 }; },
    approvalState: async () => {
      if (gh.state instanceof Error) throw gh.state;
      return gh.state;
    },
    submitPullRequestReview: async (_o: string, _r: string, _n: number, review: any) => { if (options.rejectReview) throw new Error("refused"); gh.reviews.push(review); return { id: 70 + gh.reviews.length }; },
  };
  setReviewRuntime({
    generation: { concernPasses: ["logic"], lookupRounds: 1, intentPass: false, fixRegressionPass: false },
    sleep: async () => undefined, github: () => github as any, llmFetch: async () => submitNothing(),
  });
  const { reviewId } = await call("reviews:enqueue", { repoId, prNumber: 1, prTitle: "Totals", prAuthor: "dev", baseSha: BASE_SHA, headSha: HEAD, trigger: "manual" });
  for (let i = 0; ; i++) {
    const { review } = await call("reviews:pipelineContext", { reviewId });
    if (review.status === "completed") break;
    if (i > 400 || review.status === "failed") throw new Error(`review ${review.status}: ${review.error}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const retry = (attempt = 0) => call("gates:approveWhenReady", { reviewId, attempt });
  const finding = (doc: Record<string, unknown>) => insert("findings", {
    reviewId, repoId, prNumber: 1, path: PATH, line: 2, severity: "low", category: "c", confidence: 1, title: "t", body: "b", status: "posted", createdAt: 1, ...doc,
  });
  /** Runs of `gates:approveWhenReady` the shard still has to make. */
  const planned = async (): Promise<number> => {
    const stub = env.SHARD.get(env.SHARD.idFromName(shard));
    return runInDurableObject(stub, (_: unknown, state: DurableObjectState) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM _jobs WHERE fn = 'gates:approveWhenReady'").one().n);
  };
  const webhook = (doc: Record<string, unknown>) => call("reviews:enqueueFromWebhook", {
    githubRepoId: 1, fullName: `${org}/app`, prNumber: 1, prTitle: "Totals", prAuthor: "dev", baseSha: BASE_SHA, headSha: HEAD, trigger: "opened", ...doc,
  });
  const withheld = async () => (await call("reviews:pipelineContext", { reviewId })).review.approvalWithheld;
  const approved = async () => (await call("reviews:get", { reviewId })).review.approvedOnGitHub;
  return { approved, withheld, webhook, gh, retry, insert, finding, repoId, planned };
}

afterEach(() => setReviewRuntime(null));

describe("approval of a clean review", () => {
  it("approves at once when the required checks already passed", async () => {
    const { gh, planned, approved } = await cleanReview("ready");
    expect(gh.reviews.map((r) => r.event)).toEqual(["APPROVE"]);
    expect(await approved()).toBe(true);
    expect(await planned()).toBe(0);
  });

  it("comments while required checks run, then approves the same revision once they pass", async () => {
    const { gh, retry, planned, approved } = await cleanReview("pending");
    expect(gh.reviews.map((r) => r.event)).toEqual(["COMMENT"]);
    expect(await approved()).toBe(false);
    expect(await planned()).toBe(1);
    expect(gh.reviews[0]!.body).toContain("Approval pending.");
    expect(await retry()).toBe("waiting");
    gh.state = new Error("GitHub is down");
    expect(await retry(1)).toBe("waiting");
    gh.state = "ready";
    expect(await retry(2)).toBe("approved");
    expect(gh.reviews[1]).toMatchObject({ event: "APPROVE", commitId: HEAD });
    expect(await approved()).toBe(true);
  });

  it("promises no approval when the review could not be posted", async () => {
    const { gh, planned, approved } = await cleanReview("pending", { rejectReview: true });
    expect(await approved()).toBe(false);
    expect(gh.checkSummary).toContain("could not be posted");
    expect(gh.checkSummary).toContain("Approval withheld.");
    expect(gh.checkSummary).not.toContain("Approval pending.");
    expect(await planned()).toBe(0);
  });

  it("gives up when something else is in the way or the hour is over", async () => {
    const { gh, retry, planned } = await cleanReview("blocked");
    expect(await planned()).toBe(0);
    expect(gh.reviews[0]).toMatchObject({ event: "COMMENT", body: expect.stringContaining("Approval withheld.") });
    expect(await retry()).toBe("stopped");
    gh.state = "pending";
    expect(await retry(5)).toBe("stopped");
    expect(gh.reviews).toHaveLength(1);
  });

  it("does not approve once a finding is open again, but ignores a small note without a thread", async () => {
    const { gh, retry, finding } = await cleanReview("pending");
    gh.state = "ready";
    await finding({ githubCommentId: 5 });
    expect(await retry()).toBe("stopped");
    expect(gh.reviews).toHaveLength(1);
    const other = await cleanReview("pending");
    other.gh.state = "ready";
    await other.finding({});
    expect(await other.retry()).toBe("approved");
  });

  it("approves a clean draft once, when it is marked ready, without another review", async () => {
    // GitHub's answer for a draft.
    const { gh, webhook, retry, withheld } = await cleanReview("blocked");
    gh.state = "ready";
    // Another event for the same head changes nothing.
    expect(await webhook({})).toMatchObject({ status: "skipped", reason: "duplicate_head_sha" });
    expect(await webhook({ ready: true })).toMatchObject({ status: "skipped", reason: "duplicate_head_sha" });
    for (let i = 0; (await withheld()) !== false && i < 200; i++) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(gh.reviews.map((r) => r.event)).toEqual(["COMMENT", "APPROVE"]);
    // Back to draft and ready again: it is already approved.
    expect(await retry()).toBe("stopped");
    await webhook({ ready: true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(gh.reviews).toHaveLength(2);
  });

  it("does not approve once a newer review of the pull request exists", async () => {
    const { gh, retry, insert, repoId } = await cleanReview("pending");
    gh.state = "ready";
    await insert("reviews", {
      repoId, prNumber: 1, prTitle: "t", prAuthor: "dev", baseSha: BASE_SHA, headSha: "c".repeat(40), trigger: "synchronize", status: "reviewing",
      filesChanged: 1, filesReviewed: 0, filesSkipped: 0, findingsPosted: 0, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0,
      totalReasoningTokens: 0, estimatedUsd: 0, estimatedPlanCredits: 0, startedAt: Date.now() + 1_000,
    });
    expect(await retry()).toBe("stopped");
    expect(gh.reviews).toHaveLength(1);
  });
});
