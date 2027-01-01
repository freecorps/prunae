// Semantic retrieval of learned rules: the ranking blend, the query and its failures, and the index inside a real review.
import { SELF, env } from "cloudflare:test";
import { chunkDiffFiles, parseUnifiedDiff } from "@freecorps/prunae-core";
import { afterEach, describe, expect, it } from "vitest";
import { scoreRules, selectRelevantRules, type RetrievableRule } from "../src/context/rulesRetrieval.ts";
import { searchSemanticRules, semanticRuleQuery } from "../src/context/semanticRules.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";
import { manifest } from "./manifest.ts";

const PATH = "src/invoice.ts";
const DIFF = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`, "@@ -1,3 +1,3 @@", " export function total(amount: number) {", "-  return amount;", "+  return amount.toFixed(2);", " }", ""].join("\n");
const partOf = (diff: string) => chunkDiffFiles(parseUnifiedDiff(diff))[0]!;

/** About money, but shares no word with the diff. */
const MONEY = "Keep monetary values in integer cents and round once.";
/** Shares words with the diff, but is about something else. */
const LEXICAL = "Every export function in an invoice module needs a doc comment.";

describe("scoreRules with vector similarities", () => {
  const rules: RetrievableRule[] = [
    { id: "money", rule: MONEY, active: true },
    { id: "lexical", rule: LEXICAL, active: true },
    { id: "other", rule: "Buttons need an accessible name.", active: true },
  ];
  const query = { paths: [PATH], text: DIFF, repoId: "r" };
  const order = (semantic?: [string, number][]) => selectRelevantRules(rules, { ...query, ...(semantic ? { semantic: new Map(semantic) } : {}) }).map((r) => r.id);

  it("lifts a rule that is close in meaning over one that only shares words", () => {
    expect(order()[0]).toBe("lexical");
    expect(order([["money", 0.62], ["lexical", 0.41], ["other", 0.35]])[0]).toBe("money");
  });

  it("keeps the lexical score of rules the index does not know, and never lets the index widen the scope", () => {
    const scored = scoreRules([...rules, { id: "off", rule: MONEY, active: false }, { id: "elsewhere", repoId: "r2", rule: MONEY, active: true }, { id: "ui", pathGlob: "ui/**", rule: MONEY, active: true }], {
      ...query, semantic: new Map([["money", 0.5], ["off", 0.99], ["elsewhere", 0.99], ["ui", 0.99], ["deleted", 0.99]]),
    });
    expect(scored.map((s) => s.rule.id).sort()).toEqual(["lexical", "money", "other"]);
    // Out-of-scope hits do not set the bar either: `money` is the closest rule that applies.
    expect(scored.find((s) => s.rule.id === "money")).toMatchObject({ semanticScore: 1, textScore: 0.6 });
    const lexical = scored.find((s) => s.rule.id === "lexical")!;
    expect(lexical.textScore).toBe(1);
    expect(lexical).not.toHaveProperty("semanticScore");
  });

  it("ranks exactly as before when the index has nothing to say", () => {
    expect(scoreRules(rules, { ...query, semantic: new Map() })).toEqual(scoreRules(rules, query));
  });
});

describe("searchSemanticRules", () => {
  const rules: RetrievableRule[] = [{ id: "a", rule: MONEY, active: true }, { id: "b", rule: LEXICAL, active: true }];
  const input = { rules, part: partOf(DIFF), repoId: "r", topK: 1 };

  it("asks about the paths and the changed lines only", async () => {
    const asked: unknown[] = [];
    const { scores } = await searchSemanticRules(async (q) => { asked.push(q); return [{ _id: "a", _score: 0.7 }]; }, input);
    expect([...scores!]).toEqual([["a", 0.7]]);
    expect(asked).toEqual([{ text: `${PATH}\nreturn amount;\nreturn amount.toFixed(2);`, limit: 100 }]);
  });

  it("does not search when every rule that applies fits", async () => {
    const search = async () => { throw new Error("searched"); };
    expect(await searchSemanticRules(search, { ...input, topK: 2 })).toEqual({});
    expect(await searchSemanticRules(search, { ...input, rules: [rules[0]!, { id: "c", rule: MONEY, active: true, pathGlob: "ui/**" }] })).toEqual({});
  });

  it("reports a failed or stalled search instead of throwing", async () => {
    expect(await searchSemanticRules(async () => { throw new Error("no binding"); }, input)).toEqual({ error: "no binding" });
    expect(await searchSemanticRules(() => new Promise(() => undefined), { ...input, timeoutMs: 20 })).toEqual({ error: "timed out after 20 ms" });
  });

  it("never ranks a rule the index cut off above the closer ones it returned", async () => {
    const near: RetrievableRule[] = Array.from({ length: 100 }, (_, i) => ({ id: `near${i}`, rule: `Monetary guideline ${i} keeps cents exact.`, active: true }));
    const all = [...near, { id: "far", rule: LEXICAL, active: true }];
    const rank = async (returned: number) => {
      const { scores } = await searchSemanticRules(async () => near.slice(0, returned).map((r, i) => ({ _id: r.id!, _score: 0.7 - i * 0.003 })), { ...input, rules: all });
      return scoreRules(all, { paths: [PATH], text: DIFF, repoId: "r", semantic: scores!, topK: 200 });
    };
    const full = await rank(100);
    expect(full[0]!.rule.id).toBe("near0");
    expect(full.find((s) => s.rule.id === "far")!.semanticScore).toBe(0);
    // With room left in the answer, a missing rule is one the index does not have yet: it keeps its text score.
    expect((await rank(99)).find((s) => s.rule.id === "far")).not.toHaveProperty("semanticScore");
  });

  it("bounds the query and gives every file a share of it", () => {
    const file = (path: string, lines: string[]) => [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ""].join("\n");
    const text = semanticRuleQuery({ files: chunkDiffFiles(parseUnifiedDiff(file("src/big.ts", Array.from({ length: 900 }, (_, i) => `const big${i} = ${i};`)) + file("src/small.ts", ["const small = 1;"]))).flatMap((p) => p.files) });
    expect(text.length).toBeLessThanOrEqual(8_000);
    expect(text).toContain("const small = 1;");
  });
});

// ---------------------------------------------------------------------------------------------------------------

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };

async function post(path: string, body: unknown): Promise<any> {
  const result: any = await (await SELF.fetch(BASE + path, { method: "POST", headers: ADMIN, body: JSON.stringify(body) })).json();
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}

function submitNothing(): Response {
  const chunks = [{ id: "c", model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "submit_review", arguments: '{"summary":"ok","findings":[]}' } }] } }] },
    { id: "c", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }];
  return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

let seq = 0;

/**
 * Reviews `DIFF` in a fresh org holding `rules`, with room for one rule, and returns the rule ids and the prepare trace.
 * `start` lets the review end first: what it still imports while Vitest closes the file fails the whole run.
 */
async function reviewWith(rules: { rule: string; active: boolean }[]) {
  const org = `semantic-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const call = (fn: string, args: unknown) => post("/api/_ember/run", { fn, args, shard, as: { subject: "ana", claims: { org } } });
  const insert = async (table: string, doc: Record<string, unknown>): Promise<string> => {
    const value = await post("/api/_ember/data/insert", { shard, table, doc });
    return typeof value === "string" ? value : value.id ?? value._id;
  };
  const endpointId = await insert("llmEndpoints", { name: "llm", provider: "opendesign", baseUrl: "https://llm.test/v1", secretRef: "", maxConcurrency: 4, headroomSlots: 0, costScale: 1, enabled: true, updatedAt: 1 });
  const repoId = await insert("repositories", { githubRepoId: 1, owner: org, name: "app", fullName: `${org}/app`, defaultBranch: "main", enabled: true, autoReview: true, timeBudgetSeconds: 300, reviewModel: "test-model", endpointId, updatedAt: 1 });
  const ids: string[] = [];
  for (const rule of rules) ids.push(await call("rules:create", { ...rule, source: "manual" }));

  const [baseSha, headSha] = ["a".repeat(40), "b".repeat(40)];
  const github: Record<string, unknown> = {
    getPullRequest: async () => ({ title: "Totals", body: "", author: { login: "dev" }, changedFiles: 1, head: { sha: headSha }, base: { sha: baseSha } }),
    getPullRequestDiff: async () => DIFF,
    listPullRequestFiles: async () => manifest(DIFF),
    getRepoTree: async (_o: string, _r: string, sha: string) => ({ sha, truncated: false, entries: [{ path: PATH, type: "blob", sha: "s", size: 60 }] }),
    getFileContent: async (_o: string, _r: string, path: string) => path === PATH
      ? { kind: "text", path, sha: "s", size: 60, text: "export function total(amount: number) {\n  return amount.toFixed(2);\n}\n" } : { kind: "missing", path },
    createCheckRun: async () => ({ id: 1 }), updateCheckRun: async () => ({ id: 1 }),
    createReview: async () => ({ id: 1 }), listReviewComments: async () => [],
  };
  setReviewRuntime({
    generation: { concernPasses: ["logic"], lookupRounds: 1, intentPass: false, fixRegressionPass: false },
    sleep: async () => undefined, learnedRulesPerPart: 1,
    github: () => github as any, llmFetch: async () => submitNothing(),
  });
  const indexed = async () => (await call("testSeed:similarRules", { text: "amount" })) as string[];
  const start = async () => {
    const { reviewId } = await call("reviews:enqueue", { repoId, prNumber: 1, prTitle: "Totals", prAuthor: "dev", baseSha, headSha, trigger: "manual" });
    const status = await until(async () => (await call("reviews:get", { reviewId })).review.status as string, (s) => ["completed", "failed", "canceled"].includes(s));
    expect(status).toBe("completed");
    const object = await env.EMBER_FILES.get(`traces/${org}/${reviewId}/prepare.json`);
    return (await object!.json()) as { parts: { learnedRules: string[] }[]; warnings: string[] };
  };
  return { ids, call, indexed, start };
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; ; i++) {
    const value = await read();
    if (done(value)) return value;
    if (i > 400) throw new Error(`never settled: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Stands in for Workers AI: money (as prose or as code) on one axis, anything else on another. */
function fakeAi(options: { failQueries?: boolean } = {}) {
  const embed = (text: string) => Array.from({ length: 1024 }, (_, i) => (i === (/monetary|toFixed/.test(text) ? 0 : 1) ? 1 : 0));
  (env as any).EMBER_AI = {
    run: async (_model: string, { text }: { text: string[] }) => {
      if (options.failQueries && text.some((t) => t.includes("toFixed"))) throw new Error("AI is down");
      return { data: text.map(embed) };
    },
  };
}

afterEach(() => {
  setReviewRuntime(null);
  delete (env as any).EMBER_AI;
});

describe("the learnedRules.semantic index", () => {
  it("follows the rule through edits, disabling and removal, within its organization", async () => {
    const one = await reviewWith([{ rule: MONEY, active: true }, { rule: LEXICAL, active: true }, { rule: "Pending rule about totals.", active: false }]);
    const other = await reviewWith([{ rule: MONEY, active: true }]);
    const [money, lexical] = one.ids as [string, string];
    await until(one.indexed, (ids) => ids.length === 2);
    expect((await one.indexed()).sort()).toEqual([money, lexical].sort());
    expect(await until(other.indexed, (ids) => ids.length === 1)).toEqual(other.ids);

    await one.call("rules:update", { ruleId: money, active: false });
    expect(await until(one.indexed, (ids) => ids.length === 1)).toEqual([lexical]);
    await one.call("rules:remove", { ruleId: lexical });
    await until(one.indexed, (ids) => ids.length === 0);
  });

  it("gives a review the rule that is close in meaning, not the one that shares words", async () => {
    fakeAi();
    const t = await reviewWith([{ rule: MONEY, active: true }, { rule: LEXICAL, active: true }]);
    await until(t.indexed, (ids) => ids.length === 2);
    const trace = await t.start();
    expect(trace.warnings.filter((w) => w.includes("semantic"))).toEqual([]);
    expect(trace.parts[0]!.learnedRules).toEqual([t.ids[0]]);
  });

  it("reviews with the lexical ranking and says so when the search fails", async () => {
    fakeAi({ failQueries: true });
    const t = await reviewWith([{ rule: MONEY, active: true }, { rule: LEXICAL, active: true }]);
    await until(t.indexed, (ids) => ids.length === 2);
    const trace = await t.start();
    expect(trace.warnings).toContain("semantic rule search unavailable, learned rules ranked by text: AI is down");
    expect(trace.parts[0]!.learnedRules).toEqual([t.ids[1]]);
  });
});
