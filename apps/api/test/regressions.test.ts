import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { correctionChanges, correctionTests, MAX_CHANGE_LINES } from "../src/quality/corrections.ts";
import { signGitHubPayload } from "../src/github/signature.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const MERGE = "b".repeat(40);
const FIX = "c".repeat(40);
const PARENT = "d".repeat(40);
const CONDITION = "Two webhooks for the same order arrive together and both charge the card.";

let seq = 0;

async function post(path: string, body: unknown): Promise<any> {
  const res = await SELF.fetch(BASE + path, { method: "POST", headers: ADMIN, body: JSON.stringify(body) });
  return res.json();
}
async function ok(path: string, body: unknown): Promise<any> {
  const result = await post(path, body);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}
const insert = async (shard: string, table: string, doc: Record<string, unknown>): Promise<string> => {
  const value = await ok("/api/_ember/data/insert", { shard, table, doc });
  return typeof value === "string" ? value : value.id ?? value._id;
};
/** A signed-in member of the shard's organization. */
const member = (shard: string, fn: string, args: unknown) =>
  post("/api/_ember/run", { fn, args, shard, as: { subject: "ana", claims: { org: shard.slice(4) } } });
async function value(shard: string, fn: string, args: unknown = {}): Promise<any> {
  const result = await member(shard, fn, args);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}
async function refused(shard: string, fn: string, args: unknown): Promise<string> {
  const result = await member(shard, fn, args);
  expect(result.ok, JSON.stringify(result)).toBe(false);
  return JSON.stringify(result);
}

const FIX_DIFF = [
  "diff --git a/src/orders.ts b/src/orders.ts",
  "--- a/src/orders.ts",
  "+++ b/src/orders.ts",
  "@@ -1,5 +1,7 @@",
  " export class Orders {",
  "   async charge(id: string) {",
  "-    await pay(id);",
  "+    // One charge per order.",
  "+    if (!(await this.lock(id))) return;",
  "+    await pay(id);",
  "   }",
  " }",
  "diff --git a/test/orders.test.ts b/test/orders.test.ts",
  "--- a/test/orders.test.ts",
  "+++ b/test/orders.test.ts",
  "@@ -1 +1,2 @@",
  ' import "./setup";',
  '+it("charges once", () => {});',
  "diff --git a/.env b/.env",
  "--- a/.env",
  "+++ b/.env",
  "@@ -1 +1,2 @@",
  " A=1",
  "+PASSWORD=hunter2",
  "",
].join("\n");
const FIXED = ["export class Orders {", "  async charge(id: string) {", "    // One charge per order.",
  "    if (!(await this.lock(id))) return;", "    await pay(id);", "  }", "}"].join("\n");
const FAULTY = ["export class Orders {", "  async charge(id: string) {", "    await pay(id);", "  }", "}"].join("\n");

/** An organization with one reviewed, merged pull request that a later commit corrected. */
async function setup(options: { enabled?: boolean; diff?: string; parents?: string[] | null } = {}) {
  const org = `regress-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const githubRepoId = 880_000 + seq;
  const installation = 890_000 + seq;
  const fullName = `${org}/app`;
  await insert("global:main", "installations", { githubInstallationId: installation, accountLogin: org, accountType: "Organization", orgShardKey: org, suspended: false, updatedAt: 1 });
  await insert("global:main", "repoDirectory", { fullName, githubRepoId, githubInstallationId: installation, orgShardKey: org, updatedAt: 1 });
  const repoId = await insert(shard, "repositories", { githubRepoId, owner: org, name: "app", fullName, defaultBranch: "main", enabled: true, autoReview: true, timeBudgetSeconds: 300, updatedAt: 1 });
  if (options.enabled !== false) await value(shard, "profiles:setOrgDefaults", { values: { "regression.enabled": true } });
  const reviewId = await insert(shard, "reviews", {
    repoId, prNumber: 9, prTitle: "Charge orders", prAuthor: "octo", baseSha: PARENT, headSha: "a".repeat(40), trigger: "opened", status: "completed", verdict: "approve",
    filesChanged: 1, filesReviewed: 1, filesSkipped: 0, findingsPosted: 0, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    estimatedUsd: 0, estimatedPlanCredits: 0, startedAt: 1, r2DiffKey: "diffs/none", mergeCommitSha: MERGE,
  });
  const reads: string[] = [];
  setReviewRuntime({
    llmFetch: async () => { throw new Error("no model call expected"); },
    github: () => ({
      getGitCommit: async (_o: string, _r: string, sha: string) => {
        if (options.parents === null) throw new Error("GitHub is down");
        return { sha, treeSha: "t", parents: options.parents ?? [PARENT], message: "", htmlUrl: null };
      },
      compareCommitsDiff: async (_o: string, _r: string, base: string, head: string) => { reads.push(`${base}...${head}`); return options.diff ?? FIX_DIFF; },
      getFileContent: async (_o: string, _r: string, path: string, ref: string) => ({ kind: "text", path, sha: "s", size: 1, text: ref === FIX ? FIXED : FAULTY }),
    }) as any,
  });
  const nominate = () => ok("/api/_ember/run", { fn: "quality:recordCorrections", args: { githubRepoId, links: [{ original: MERGE, sha: FIX, kind: "fix" }] }, shard });
  expect(await nominate()).toBe(1);
  const list = () => value(shard, "regressions:list");
  const block = { reviewId, path: "src/orders.ts", change: "added", line: 3, condition: CONDITION };
  const nominateAll = (...links: { sha: string; push?: string }[]) => ok("/api/_ember/run", { fn: "quality:recordCorrections", shard,
    args: { githubRepoId, links: links.map(link => ({ original: MERGE, kind: "fix", ...link })) } });
  /** A push to the default branch, oldest commit first, as GitHub sends it. */
  const push = async (...shas: string[]) => {
    const body = JSON.stringify({ ref: "refs/heads/main", after: shas.at(-1), commits: shas.map(id => ({ id, message: `Correct orders\n\nFixes: ${MERGE}` })),
      repository: { id: githubRepoId, full_name: fullName, default_branch: "main" }, installation: { id: installation, account: { login: org, type: "Organization" } } });
    const result = await SELF.fetch(BASE + "/webhooks/github", { method: "POST", body, headers: { "content-type": "application/json", "x-github-event": "push",
      "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await signGitHubPayload("whsec_test_prunae", body) } });
    return (await result.json() as { dispatch: unknown }).dispatch;
  };
  return { shard, repoId, reviewId, reads, list, block, nominateAll, push };
}

afterEach(() => setReviewRuntime(null));

describe("blocks of a correction", () => {
  it("offers changed code on both sides, without tests, comments or lone punctuation", () => {
    const files = parseUnifiedDiff(FIX_DIFF);
    expect(correctionChanges(files).filter(c => c.path !== ".env")).toEqual([
      { path: "src/orders.ts", change: "removed", line: 3, endLine: 3, code: "    await pay(id);" },
      { path: "src/orders.ts", change: "added", line: 3, endLine: 5, code: "    // One charge per order.\n    if (!(await this.lock(id))) return;\n    await pay(id);" },
    ]);
    expect(correctionTests(files)).toEqual(["test/orders.test.ts"]);
    const noise = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,4 @@\n x();\n+// note\n+  }\n y();\n");
    expect(correctionChanges(noise)).toEqual([]);
    const short = parseUnifiedDiff("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n x();\n+  n += 1;\n y();\n");
    expect(correctionChanges(short)).toEqual([]);
  });

  it("splits a long block and keeps its line numbers", () => {
    const added = Array.from({ length: MAX_CHANGE_LINES + 3 }, (_, i) => `+call(${i});`).join("\n");
    const files = parseUnifiedDiff(`diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1,${MAX_CHANGE_LINES + 3} @@\n${added}\n`);
    expect(correctionChanges(files).map(c => [c.line, c.endLine])).toEqual([[1, MAX_CHANGE_LINES], [MAX_CHANGE_LINES + 1, MAX_CHANGE_LINES + 3]]);
  });
});

describe("regression memory", () => {
  it("records the confirmed block from GitHub, with its symbol and author", async () => {
    const t = await setup();
    expect(await t.list()).toMatchObject({ enabled: true, memories: [], corrections: [{ reviewId: t.reviewId, prNumber: 9, fixSha: FIX, fixKind: "fix", dismissible: true }] });

    const seen = await value(t.shard, "regressions:inspect", { reviewId: t.reviewId });
    expect(seen.changes.map((c: any) => [c.path, c.change])).toEqual([["src/orders.ts", "removed"], ["src/orders.ts", "added"]]);
    expect(JSON.stringify(seen)).not.toContain("hunter2");
    expect(seen).toMatchObject({ total: 2, tests: ["test/orders.test.ts"] });
    expect(t.reads).toEqual([`${PARENT}...${FIX}`]);

    const id = await value(t.shard, "regressions:record", { ...t.block, testPath: "test/orders.test.ts" });
    const after = await t.list();
    expect(after.corrections).toEqual([]);
    expect(after.memories).toMatchObject([{ id, prNumber: 9, fixSha: FIX, path: "src/orders.ts", symbol: "Orders.charge", change: "added", line: 3, endLine: 5,
      condition: CONDITION, testPath: "test/orders.test.ts", status: "active" }]);
    expect(after.memories[0].code).toContain("this.lock(id)");
    expect(await value(t.shard, "regressions:history", { memoryId: id })).toMatchObject([{ action: "regression.recorded", actor: "ana" }]);
  });

  it("anchors a removed block in the parent commit", async () => {
    const t = await setup();
    await value(t.shard, "regressions:record", { ...t.block, change: "removed" });
    expect((await t.list()).memories).toMatchObject([{ change: "removed", line: 3, endLine: 3, symbol: "Orders.charge", code: "    await pay(id);" }]);
  });

  it("refuses blocks, tests and descriptions that do not come from the correction", async () => {
    const t = await setup();
    expect(await refused(t.shard, "regressions:record", { ...t.block, line: 4 })).toContain("Pick a block");
    expect(await refused(t.shard, "regressions:record", { ...t.block, path: ".env", line: 2 })).toContain("Pick a block");
    expect(await refused(t.shard, "regressions:record", { ...t.block, testPath: "test/other.test.ts" })).toContain("Pick a test");
    expect(await refused(t.shard, "regressions:record", { ...t.block, condition: " short " })).toContain("Describe when");
    expect((await t.list()).memories).toEqual([]);
  });

  it("keeps every correction of a pull request, each with its own memory", async () => {
    const t = await setup();
    const [second, third] = ["e".repeat(40), "f".repeat(40)];
    expect(await t.nominateAll({ sha: second }, { sha: second }, { sha: FIX }, { sha: third })).toBe(2);
    const open = async () => (await t.list()).corrections.map((c: any) => c.fixSha);
    expect(await open()).toEqual([FIX, second, third]);
    await value(t.shard, "regressions:inspect", { reviewId: t.reviewId, fixSha: second });
    expect(t.reads).toEqual([`${PARENT}...${second}`]);
    const memoryId = await value(t.shard, "regressions:record", { ...t.block, fixSha: second });
    expect((await t.list()).memories).toMatchObject([{ id: memoryId, fixSha: second }]);
    expect(await open()).toEqual([FIX, third]);
    expect(await refused(t.shard, "regressions:record", { ...t.block, fixSha: second })).toContain("not open");
    await value(t.shard, "quality:dismissCorrection", { reviewId: t.reviewId, fixSha: third });
    expect(await open()).toEqual([FIX]);
    await value(t.shard, "quality:dismissCorrection", { reviewId: t.reviewId });
    expect(await open()).toEqual([]);
    expect(await t.nominateAll({ sha: third })).toBe(0);
  });

  it("takes a merge commit and the commits it merges for one correction, whichever arrives first", async () => {
    const [merge, commit] = ["e".repeat(40), "f".repeat(40)];
    const pushed = [{ sha: commit, push: merge }, { sha: merge, push: merge }];
    const first = await setup();
    expect(await first.nominateAll({ sha: merge })).toBe(1);
    expect(await first.nominateAll(...pushed)).toBe(0);
    const later = await setup();
    expect(await later.nominateAll(...pushed)).toBe(1);
    expect(await later.nominateAll({ sha: merge })).toBe(0);
  });

  it("keeps two corrections of one push apart, unless its head is a merge or GitHub does not say", async () => {
    const [commit, head] = ["e".repeat(40), "f".repeat(40)];
    for (const [parents, recorded] of [[[PARENT], 2], [[PARENT, commit], 1], [null, 1]] as const) {
      const t = await setup({ parents: parents && [...parents] });
      expect(await t.push(commit, head)).toEqual({ kind: "corrections", recorded });
      expect((await t.list()).corrections.map((c: any) => c.fixSha)).toEqual([FIX, commit, head].slice(0, 1 + recorded));
    }
  });

  it("finds a memory's history behind hundreds of other entries", async () => {
    const t = await setup();
    const memoryId = await value(t.shard, "regressions:record", t.block);
    for (let i = 0; i < 26; i++) {
      await Promise.all(Array.from({ length: 20 }, (_, n) => value(t.shard, "profiles:setOrgDefaults", { values: { "regression.enabled": true, "comments.max_inline": 1 + ((i + n) % 9) } })));
    }
    for (const args of [{ memoryId }, {}]) expect(await value(t.shard, "regressions:history", args)).toMatchObject([{ action: "regression.recorded", memoryId }]);
  }, 60_000);

  it("keeps one memory when two people record the same correction", async () => {
    const t = await setup();
    const results = await Promise.all([member(t.shard, "regressions:record", t.block), member(t.shard, "regressions:record", t.block)]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect((await t.list()).memories).toHaveLength(1);
  });

  it("archives, restores and only then deletes, leaving a trail", async () => {
    const t = await setup();
    const memoryId = await value(t.shard, "regressions:record", t.block);
    expect(await refused(t.shard, "regressions:remove", { memoryId })).toContain("Archive the memory");
    await value(t.shard, "regressions:setArchived", { memoryId, archived: true });
    await value(t.shard, "regressions:setArchived", { memoryId, archived: true });
    expect(await t.list()).toMatchObject({ corrections: [], memories: [{ status: "archived" }] });
    await value(t.shard, "regressions:setArchived", { memoryId, archived: false });
    expect((await t.list()).memories[0].status).toBe("active");
    await value(t.shard, "regressions:setArchived", { memoryId, archived: true });
    await value(t.shard, "regressions:remove", { memoryId });
    // The correction can be recorded again with another block.
    expect(await t.list()).toMatchObject({ memories: [], corrections: [{ reviewId: t.reviewId }] });
    expect((await value(t.shard, "regressions:history")).map((h: any) => h.action).sort()).toEqual([
      "regression.archived", "regression.archived", "regression.recorded", "regression.removed", "regression.restored"]);
  });

  it("reads nothing from GitHub while it is off, and keeps memories manageable", async () => {
    const off = await setup({ enabled: false });
    expect(await off.list()).toEqual({ enabled: false, corrections: [], memories: [] });
    expect(await refused(off.shard, "regressions:inspect", { reviewId: off.reviewId })).toContain("not open");
    expect(await refused(off.shard, "regressions:record", off.block)).toContain("not open");
    expect(off.reads).toEqual([]);

    const t = await setup();
    const memoryId = await value(t.shard, "regressions:record", t.block);
    await value(t.shard, "profiles:setOrgDefaults", { values: { "regression.enabled": false } });
    expect(await t.list()).toMatchObject({ enabled: false, memories: [{ id: memoryId }] });
    await value(t.shard, "regressions:setArchived", { memoryId, archived: true });
  });

  it("drops dismissed corrections and refuses oversized ones", async () => {
    const t = await setup({ diff: FIX_DIFF + " ".repeat(80_000) });
    expect(await refused(t.shard, "regressions:inspect", { reviewId: t.reviewId })).toContain("too large");
    await value(t.shard, "quality:dismissCorrection", { reviewId: t.reviewId });
    expect((await t.list()).corrections).toEqual([]);
    expect(await refused(t.shard, "regressions:record", t.block)).toContain("not open");
  });

  it("never reaches another organization's corrections or memories", async () => {
    const a = await setup();
    const memoryId = await value(a.shard, "regressions:record", a.block);
    const b = await setup();
    expect((await b.list()).memories).toEqual([]);
    expect(await refused(b.shard, "regressions:setArchived", { memoryId, archived: true })).not.toContain(CONDITION);
    const crossed = await SELF.fetch(`${BASE}/api/query`, { method: "POST",
      headers: { authorization: `Bearer user:ana|ana@example.com|Ana|${b.shard.slice(4)}`, "content-type": "application/json" },
      body: JSON.stringify({ fn: "regressions:list", args: {}, shard: a.shard }) });
    expect(await crossed.text()).not.toContain(CONDITION);
    expect((await a.list()).memories[0].status).toBe("active");
  });
});
