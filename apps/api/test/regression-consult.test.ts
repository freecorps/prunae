import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { limitMatches, regressionClaim, regressionMatches, regressionStatus, type RegressionProbe } from "../src/quality/regressions.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";

const PATH = "apps/api/src/github/client.ts";
const FIX = "2d8f3b7cb28e1519bdad332df802ed0d897296da";
const FAULTY_LINE = '    const log = await this.#fetch(target.href, { redirect: "error", signal: AbortSignal.timeout(10_000) });';
const FIXED_LINE = '    const log = await this.#fetch(target.href, { redirect: "manual", signal: AbortSignal.timeout(10_000) });';
const COMMENT = '    // Workers reject `redirect: "error"`. With "manual" a second redirect is a 3xx, refused below.';
const CONDITION = "Workers throw on redirect: \"error\", so no job log is ever downloaded.";

/** The correction of this repository's pull request #110, as it was merged. */
const protection: RegressionProbe = { id: "m1", prNumber: 95, fixSha: FIX, path: PATH, symbol: "GitHubClient.jobLog", change: "added",
  code: `${COMMENT}\n${FIXED_LINE}`, condition: CONDITION };
const fault: RegressionProbe = { ...protection, id: "m2", change: "removed", code: FAULTY_LINE };

const hunk = (path: string, lines: string[], start = 1066) => {
  const count = (skip: string) => lines.filter(l => l[0] !== skip).length;
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    `@@ -${start},${count("+")} +${start},${count("-")} @@`, ...lines, ""].join("\n");
};
const before = '       throw invalid("unexpected job log location");';
const after = '     if (!log.ok || !log.body) throw invalid("job log unavailable");';
const REVERT = hunk(PATH, [before, "     }", `-${COMMENT}`, `-${FIXED_LINE}`, `+${FAULTY_LINE}`, after]);
const match = (diff: string, memories = [protection, fault]) => regressionMatches(memories, parseUnifiedDiff(diff));

describe("which memories a diff undoes", () => {
  it("finds the reverted correction from either side, on the changed line", () => {
    expect(match(REVERT).map(m => [m.memory.id, m.path, m.line, m.strength, m.samePath])).toEqual([["m1", PATH, 1068, 1, true], ["m2", PATH, 1068, 1, true]]);
    expect(match(REVERT, [protection])[0]!.lines).toEqual([FIXED_LINE]);
  });

  it("points at the place a protection was deleted from", () => {
    const [found] = match(hunk(PATH, [before, `-${FIXED_LINE}`, after]), [protection]);
    expect(found).toMatchObject({ line: 1067, lines: [FIXED_LINE] });
  });

  it("stays silent when the same protection moved within the file", () => {
    const moved = [before, `-${FIXED_LINE}`, after, " ", "+  async #download(target: URL) {", `+  ${FIXED_LINE}`, "+  }"];
    expect(match(hunk(PATH, moved))).toEqual([]);
  });

  it("leaves the same line in another file to the verifier, after the clear cases", () => {
    const logs = "apps/api/src/github/logs.ts";
    const diff = hunk(PATH, [before, `-${FIXED_LINE}`, after]) + hunk(logs, [" x", `+${FIXED_LINE}`]);
    const [found] = match(diff, [protection]);
    expect(found).toMatchObject({ path: PATH, elsewhere: [logs] });
    expect(regressionClaim(found!).body).toContain(`adds the same lines in ${logs}`);
    const clear = { ...protection, id: "clear", code: "    checkHost(target.hostname);" };
    const both = hunk(PATH, [before, `-${FIXED_LINE}`, `-${clear.code}`, after]) + hunk(logs, [" x", `+${FIXED_LINE}`]);
    expect(match(both, [protection, clear]).map(m => m.memory.id)).toEqual(["clear", "m1"]);
  });

  it("does not take a copy in a test for a moved protection", () => {
    expect(match(hunk(PATH, [before, `-${FIXED_LINE}`, after]) + hunk("apps/api/test/logs.test.ts", [" x", `+${FIXED_LINE}`]))).toHaveLength(1);
  });

  it("ignores comments, deleted files, unrelated changes and a stray line of a longer faulty block", () => {
    expect(match(hunk(PATH, [before, `-${COMMENT}`, after]))).toEqual([]);
    expect(match(`diff --git a/${PATH} b/${PATH}\ndeleted file mode 100644\n--- a/${PATH}\n+++ /dev/null\n@@ -1 +0,0 @@\n-${FIXED_LINE}\n`)).toEqual([]);
    expect(match(hunk(PATH, [before, "+    const other = 1234;", after]))).toEqual([]);
    const long = { ...fault, code: [FAULTY_LINE, "    const reader = first(log);", "    const decoder = second(log);"].join("\n") };
    expect(match(hunk(PATH, [before, `+${FAULTY_LINE}`, after]), [long])).toEqual([]);
  });

  it("marks matches in other files, and keeps the strongest three per part, one per memory", () => {
    const other = hunk("src/copy.ts", [" x", `-${FIXED_LINE}`]);
    expect(match(other, [protection])).toMatchObject([{ path: "src/copy.ts", samePath: false }]);
    const many = match(REVERT, Array.from({ length: 5 }, (_, i) => ({ ...protection, id: `m${i}` })));
    const { kept, skipped } = limitMatches([...many, ...many], [{ files: [PATH] }]);
    expect(kept.map(m => m.memory.id)).toEqual(["m0", "m1", "m2"]);
    expect(skipped.map(m => m.memory.id)).toEqual(["m3", "m4"]);
  });

  it("does not check a weaker match instead of the strongest one the limit left out", () => {
    const memories = Array.from({ length: 4 }, (_, i) => ({ ...protection, id: `m${i}` }));
    const found = match(REVERT, memories);
    const copy = { ...found[3]!, path: "src/copy.ts", samePath: false };
    const { kept, skipped } = limitMatches([...found, copy], [{ files: [PATH] }, { files: ["src/copy.ts"] }]);
    expect(kept.map(m => m.memory.id)).toEqual(["m0", "m1", "m2"]);
    expect(skipped.map(m => [m.memory.id, m.path])).toEqual([["m3", PATH]]);
  });

  it("follows a file deleted and written again elsewhere, up to where the protection should be", () => {
    const kept = ["  const target = locate(job);", "  checkHost(target.hostname);", "  const reader = first(target);", "  return decode(reader);"];
    const gone = [...kept.slice(0, 2), FIXED_LINE, ...kept.slice(2), ...Array.from({ length: 8 }, (_, i) => `  oldHelper${i}(target);`)];
    const deleted = `diff --git a/${PATH} b/${PATH}\ndeleted file mode 100644\n--- a/${PATH}\n+++ /dev/null\n@@ -1,${gone.length} +0,0 @@\n${gone.map(l => `-${l}\n`).join("")}`;
    const written = (lines: string[]) => `diff --git a/src/logs.ts b/src/logs.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/logs.ts\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}\n`).join("")}`;
    const [found, ...rest] = match(deleted + written(["// Logs", ...kept]), [protection]);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ path: "src/logs.ts", sourcePath: PATH, line: 3, lines: [FIXED_LINE], samePath: true });
    expect(regressionClaim(found!).body).toContain(`its code is now in src/logs.ts`);
    // The protection went along, or the new file has other code.
    expect(match(deleted + written([...kept.slice(0, 2), FIXED_LINE, ...kept.slice(2)]), [protection])).toEqual([]);
    expect(match(deleted + written([kept[0]!, "  somethingElse(entirely);"]), [protection])).toEqual([]);
  });

  it("states the historical reference in the claim", () => {
    const claim = regressionClaim(match(REVERT)[0]!);
    expect(claim).toMatchObject({ path: PATH, line: 1068, title: expect.stringContaining("#95") });
    for (const part of [FIX, CONDITION, FIXED_LINE]) expect(claim.body).toContain(part);
  });

  it("alerts only on a confirmed failure decided in the changed code", () => {
    const files = parseUnifiedDiff(REVERT);
    const verdict = { verdict: "confirmed" as const, reachable: true, introducedByPr: true, actionable: true, reason: "x", decidingLines: [{ path: PATH, line: 1068 }] };
    expect(regressionStatus(verdict, files)).toBe("alert");
    expect(regressionStatus({ ...verdict, decidingLines: [{ path: PATH, line: 10 }] }, files)).toBe("inconclusive");
    expect(regressionStatus({ ...verdict, verdict: "undetermined" }, files)).toBe("inconclusive");
    expect(regressionStatus(undefined, files)).toBe("inconclusive");
    for (const patch of [{ verdict: "refuted" as const }, { reachable: false }, { introducedByPr: false }]) {
      expect(regressionStatus({ ...verdict, ...patch }, files)).toBe("cleared");
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Through the shard
// ---------------------------------------------------------------------------------------------------------------

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const HEAD_SHA = "a".repeat(40);
const BASE_SHA = "d".repeat(40);
let seq = 0;

async function post(path: string, body: unknown): Promise<any> {
  const result: any = await (await SELF.fetch(BASE + path, { method: "POST", headers: ADMIN, body: JSON.stringify(body) })).json();
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}

type Verdict = "confirmed" | "refuted" | "down";
interface Options { enabled?: boolean; diff?: string; verdict?: Verdict; memory?: Record<string, unknown>; endpoint?: boolean; head?: () => string; state?: "open" | "closed"; onCall?: () => Promise<void>; baseText?: string; githubDown?: boolean }

async function setup(options: Options = {}) {
  const org = `consult-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const [githubRepoId, installation, fullName] = [980_000 + seq, 990_000 + seq, `${org}/app`];
  const insert = async (at: string, table: string, doc: Record<string, unknown>): Promise<string> => {
    const value = await post("/api/_ember/data/insert", { shard: at, table, doc });
    return typeof value === "string" ? value : value.id ?? value._id;
  };
  const call = (fn: string, args: unknown = {}) => post("/api/_ember/run", { fn, args, shard, as: { subject: "ana", claims: { org } } });
  await insert("global:main", "installations", { githubInstallationId: installation, accountLogin: org, accountType: "Organization", orgShardKey: org, suspended: false, updatedAt: 1 });
  await insert("global:main", "repoDirectory", { fullName, githubRepoId, githubInstallationId: installation, orgShardKey: org, updatedAt: 1 });
  const endpointId = options.endpoint === false ? undefined : await insert(shard, "llmEndpoints", {
    name: "llm", provider: "opendesign", baseUrl: "https://llm.test/v1", secretRef: "", maxConcurrency: 4, headroomSlots: 0, costScale: 1, enabled: true, updatedAt: 1 });
  const repoId = await insert(shard, "repositories", { githubRepoId, owner: org, name: "app", fullName, defaultBranch: "main", enabled: true, autoReview: true,
    timeBudgetSeconds: 300, reviewModel: "test-model", updatedAt: 1, ...(endpointId ? { endpointId } : {}) });
  if (options.enabled !== false) await call("profiles:setOrgDefaults", { values: { "regression.enabled": true } });
  const review = (prNumber: number, status: string) => insert(shard, "reviews", {
    repoId, prNumber, prTitle: "Tidy the client", prAuthor: "octo", baseSha: BASE_SHA, headSha: HEAD_SHA, trigger: "opened", status, filesChanged: 1, filesReviewed: 1,
    filesSkipped: 0, findingsPosted: 0, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, estimatedUsd: 0, estimatedPlanCredits: 0, startedAt: 1,
  });
  const { id: _, ...stored } = protection;
  const memoryId = await insert(shard, "regressionMemories", { ...stored, repoId, reviewId: await review(95, "completed"), originalSha: "b".repeat(40), fixKind: "fix",
    line: 1068, endLine: 1069, status: "active", createdAt: 1, updatedAt: 1, ...options.memory });
  const reviewId = await review(120, "publishing");

  const seen = { github: 0, prompts: [] as string[], hosts: [] as string[] };
  setReviewRuntime({
    github: () => ({
      getPullRequest: async () => { seen.github++; return { number: 120, title: "Tidy the client", body: "", state: options.state ?? "open", author: { login: "octo" },
        base: { ref: "main", sha: BASE_SHA }, head: { ref: "x", sha: options.head?.() ?? HEAD_SHA } }; },
      getPullRequestDiff: async () => options.diff ?? REVERT,
      getFileContent: async (_o: string, _r: string, path: string, ref: string) => {
        if (options.githubDown) throw new Error("502");
        const text = ref === BASE_SHA ? options.baseText ?? "" : "line\n".repeat(1100);
        return { kind: "text", path, sha: "s", size: text.length, text };
      },
      getRepoTree: async () => ({ sha: HEAD_SHA, truncated: false, entries: [] }),
    }) as any,
    llmFetch: async (url, init) => {
      const host = new URL(String(url)).host;
      seen.hosts.push(host);
      if (host === "spent.test") return new Response(JSON.stringify({ error: { message: "quota spent" } }), { status: 402 });
      seen.prompts.push(String(init.body));
      await options.onCall?.();
      if (options.verdict === "down") return new Response(JSON.stringify({ error: { message: "no balance" } }), { status: 402 });
      const args = { verdict: options.verdict ?? "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: [`${PATH}:1068`], reason: "Workers throw here again." };
      const chunks = [{ id: "c", model: "test-model", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "submit_verdict", arguments: JSON.stringify(args) } }] } }] },
        { id: "c", model: "test-model", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }];
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  const get = () => call("reviews:get", { reviewId });
  const complete = () => call("reviews:markStatus", { reviewId, status: "completed", verdict: "approve" });
  const settled = async () => {
    for (let i = 0; i < 400; i++) {
      const value = await get();
      if (value.review.status === "completed" && value.review.regressionStatus !== "pending") return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("the consultation never settled");
  };
  const patch = (table: string, id: string, fields: unknown) => post("/api/_ember/data/patch", { shard, table, id, fields });
  return { shard, call, insert, patch, endpointId, memoryId, reviewId, seen, get, complete, settled, review };
}

afterEach(() => setReviewRuntime(null));

describe("consulting memories after a review", () => {
  it("alerts on the reversion of a real correction, without touching the review", async () => {
    const t = await setup();
    await t.complete();
    const { review, findings, regressions } = await t.settled();
    expect(regressions).toEqual({ unavailable: false, checks: [{ id: expect.any(String), status: "alert", path: PATH, line: 1068, reason: "Workers throw here again.",
      condition: CONDITION, prNumber: 95, fixSha: FIX, fixKind: "fix" }] });
    expect(review).toMatchObject({ verdict: "approve", findingsPosted: 0 });
    expect(findings).toEqual([]);
    expect(t.seen.prompts).toHaveLength(1);
    expect((await t.call("regressions:list")).memories).toMatchObject([{ checks: 1, alerts: 1 }]);
  });

  it("stays silent, with no model call, when the protection only moved", async () => {
    const t = await setup({ diff: hunk(PATH, [before, `-${FIXED_LINE}`, after, "+  async #download(target: URL) {", `+${FIXED_LINE}`, "+  }"]) });
    await t.complete();
    const value = await t.settled();
    expect(value.review.regressionStatus).toBe("checked");
    expect(value.regressions).toBeUndefined();
    expect(t.seen.prompts).toEqual([]);
  });

  it("stays silent when the verifier finds an equivalent protection", async () => {
    const equivalent = '    const log = await this.#follow(target, "manual");';
    const t = await setup({ verdict: "refuted", diff: hunk(PATH, [before, `-${FIXED_LINE}`, `+${equivalent}`, after]) });
    await t.complete();
    expect((await t.settled()).regressions).toBeUndefined();
    expect(t.seen.prompts).toHaveLength(1);
    expect((await t.call("regressions:list")).memories).toMatchObject([{ checks: 1, alerts: 0 }]);
  });

  it("reads pull requests too large for the analyses that send the whole diff, up to a limit", async () => {
    const padding = (lines: number) => hunk("src/other.ts", Array.from({ length: lines }, (_, i) => `+const value${i} = "${"x".repeat(80)}";`));
    const large = await setup({ diff: padding(1_500) + REVERT });
    await large.complete();
    expect((await large.settled()).regressions).toMatchObject({ checks: [{ status: "alert" }] });
    expect(large.seen.prompts.join("")).not.toContain("value700");
    const huge = await setup({ diff: padding(11_000) + REVERT });
    await huge.complete();
    expect((await huge.settled()).regressions).toEqual({ unavailable: true, checks: [] });
  });

  it("follows a renamed file only under the same symbol", async () => {
    const moved = "src/logs.ts";
    const body = ["export class GitHubClient {", "  async jobLog(target: URL) {", FIXED_LINE, "    return log;", "  }", "}", ""].join("\n");
    const diff = hunk(moved, ["   async jobLog(target: URL) {", `-${FIXED_LINE}`, "     return log;"], 2);
    const t = await setup({ diff, baseText: body });
    await t.complete();
    await t.settled();
    expect(t.seen.prompts).toHaveLength(1);
    const other = await setup({ diff, baseText: body.replace("jobLog", "somethingElse") });
    await other.complete();
    expect((await other.settled()).regressions).toBeUndefined();
    expect(other.seen.prompts).toEqual([]);
  });

  it("consults nothing while off, or without active memories", async () => {
    for (const options of [{ enabled: false }, { memory: { status: "archived" } }]) {
      const t = await setup(options);
      await t.complete();
      const { review } = await t.settled();
      expect(review.regressionStatus).toBeUndefined();
      expect(t.seen).toEqual({ github: 0, prompts: [], hosts: [] });
    }
  });

  it("hides what came from a memory once it is archived, even while it is being checked", async () => {
    const t = await setup();
    await t.complete();
    await t.settled();
    await t.call("regressions:setArchived", { memoryId: t.memoryId, archived: true });
    expect((await t.get()).regressions).toBeUndefined();

    let archive = async () => {};
    const racing = await setup({ onCall: () => archive() });
    archive = async () => { await racing.call("regressions:setArchived", { memoryId: racing.memoryId, archived: true }); };
    await racing.complete();
    expect((await racing.settled()).regressions).toBeUndefined();
    expect((await racing.call("regressions:list")).memories).toMatchObject([{ checks: 0 }]);
  });

  it("drops the answer when the pull request moved on meanwhile", async () => {
    let called = false;
    const t = await setup({ onCall: async () => { called = true; }, head: () => (called ? "e".repeat(40) : HEAD_SHA) });
    await t.complete();
    expect((await t.settled()).regressions).toBeUndefined();
    expect(called).toBe(true);
  });

  it("still checks a pull request that was merged right after its review", async () => {
    const t = await setup({ state: "closed" });
    await t.complete();
    expect((await t.settled()).regressions).toMatchObject({ checks: [{ status: "alert" }] });
  });

  it("shows a comparison still going, and reports one that died", async () => {
    let answered = false;
    // Polled: a promise settled from the test would cross Durable Objects.
    const t = await setup({ onCall: async () => { while (!answered) await new Promise(resolve => setTimeout(resolve, 10)); } });
    await t.complete();
    expect((await t.get()).regressions).toEqual({ unavailable: false, pending: true, checks: [] });
    while (!t.seen.prompts.length) await new Promise(resolve => setTimeout(resolve, 10));
    await t.call("regressionConsult:settled", { workId: "w", context: { reviewId: t.reviewId }, result: { kind: "failed", error: "gone" } });
    expect((await t.get()).regressions).toEqual({ unavailable: true, checks: [] });
    // An answer that arrives after all changes nothing.
    answered = true;
    await new Promise(resolve => setTimeout(resolve, 200));
    expect((await t.get()).regressions).toEqual({ unavailable: true, checks: [] });
  });

  it("moves to the fallback endpoint while the quota is spent", async () => {
    for (const known of [true, false]) {
      const t = await setup();
      const fallback = await t.insert(t.shard, "llmEndpoints", { name: "spare", provider: "opendesign", baseUrl: "https://spare.test/v1", secretRef: "",
        maxConcurrency: 4, headroomSlots: 0, costScale: 1, enabled: true, updatedAt: 1 });
      await t.patch("llmEndpoints", t.endpointId!, { baseUrl: "https://spent.test/v1", fallbackEndpointId: fallback, ...(known ? { exhaustedUntil: Date.now() + 3_600_000 } : {}) });
      await t.complete();
      expect((await t.settled()).regressions).toMatchObject({ checks: [{ status: "alert" }] });
      expect(t.seen.hosts).toEqual(known ? ["spare.test"] : ["spent.test", "spare.test"]);
      const listed: any = await (await SELF.fetch(`${BASE}/api/_ember/data/list?shard=${encodeURIComponent(t.shard)}&table=usageLedger&limit=10`, { headers: ADMIN })).json();
      expect(listed.value.page ?? listed.value.rows ?? listed.value).toMatchObject([{ stage: "regression", endpointId: fallback }]);
    }
  });

  it("says when nothing could be checked instead of looking clean", async () => {
    const none = await setup({ endpoint: false });
    await none.complete();
    expect((await none.settled()).regressions).toEqual({ unavailable: true, checks: [] });
    const down = await setup({ verdict: "down" });
    await down.complete();
    expect((await down.settled()).regressions).toMatchObject({ checks: [{ status: "inconclusive", path: PATH }] });
  });

  it("reports the memories over the limit instead of leaving them out", async () => {
    const guards = [1, 2, 3, 4].map(n => `    assertProtection${n}(target.hostname);`);
    const t = await setup({ verdict: "refuted", memory: { code: guards[0] }, diff: hunk(PATH, [before, ...guards.map(g => `-${g}`), after]) });
    const { review } = await t.get();
    const { id: _, ...stored } = protection;
    for (const [i, code] of guards.slice(1).entries()) {
      await t.insert(t.shard, "regressionMemories", { ...stored, code, repoId: review.repoId, reviewId: await t.review(96 + i, "publishing"), originalSha: "b".repeat(40),
        fixKind: "fix", line: 1068, endLine: 1068, status: "active", createdAt: 1, updatedAt: 1 });
    }
    await t.complete();
    expect((await t.settled()).regressions).toMatchObject({ unavailable: false, checks: [{ status: "inconclusive", path: PATH, reason: expect.stringContaining("more remembered corrections") }] });
    expect(t.seen.prompts).toHaveLength(3);
  });

  it("says when GitHub did not give the file that would tell the symbol", async () => {
    const diff = hunk("src/logs.ts", ["   async jobLog(target: URL) {", `-${FIXED_LINE}`, "     return log;"], 2);
    const t = await setup({ diff, githubDown: true });
    await t.complete();
    expect((await t.settled()).regressions).toMatchObject({ checks: [{ status: "inconclusive", path: "src/logs.ts", reason: expect.stringContaining("could not be read") }] });
    expect(t.seen.prompts).toEqual([]);
  });

  it("deletes the checks of a deleted memory", async () => {
    const t = await setup();
    await t.complete();
    await t.settled();
    await t.call("regressions:setArchived", { memoryId: t.memoryId, archived: true });
    await t.call("regressions:remove", { memoryId: t.memoryId });
    expect((await t.get()).regressions).toBeUndefined();
  });
});
