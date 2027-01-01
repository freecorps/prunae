// Functions a pull request adds that the repository already has: from the completed review to the review page.
import { SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { GitHubApiError } from "../src/github/client.ts";
import { parseRepeats } from "../src/review/repeats.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const [BASE_SHA, HEAD_SHA] = ["d".repeat(40), "a".repeat(40)];
let seq = 0;

const jaccard = (name: string) => `export function ${name}(left: readonly string[], right: readonly string[]): number {
  const known = new Set(left);
  let shared = 0;
  for (const token of new Set(right)) if (known.has(token)) shared += 1;
  const union = known.size + new Set(right).size - shared;
  return union === 0 ? 0 : shared / union;
}
`;
const UNRELATED = `export function greet(person: Person) {
  const title = person.title ?? "friend";
  const suffix = person.formal ? "." : "!";
  return ["Hello", title, person.surname].join(" ") + suffix;
}
`;

function tarball(files: Record<string, string>): ReadableStream<Uint8Array> {
  const encode = (text: string) => new TextEncoder().encode(text);
  const blocks = Object.entries(files).map(([path, body]) => {
    const data = encode(body);
    const out = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
    out.set(encode(`root/${path}`), 0);
    out.set(encode(data.length.toString(8).padStart(11, "0")), 124);
    out.set(encode("0"), 156);
    out.set(encode("ustar\0"), 257);
    out.set(data, 512);
    return out;
  });
  return new Blob([...blocks, new Uint8Array(1024)] as any).stream().pipeThrough(new CompressionStream("gzip") as any);
}
const newFile = (path: string, text: string) => {
  const lines = text.trimEnd().split("\n");
  return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(l => `+${l}`), ""].join("\n");
};

async function post(path: string, body: unknown): Promise<any> {
  const result: any = await (await SELF.fetch(BASE + path, { method: "POST", headers: ADMIN, body: JSON.stringify(body) })).json();
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}

interface Options { enabled?: boolean; endpoint?: boolean; answer?: (ids: string[]) => unknown[] | null }

async function setup(options: Options = {}) {
  const org = `repeats-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const [githubRepoId, installation, fullName] = [870_000 + seq, 860_000 + seq, `${org}/app`];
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
  const turn = (on: boolean) => call("profiles:setOrgDefaults", { values: { "repeats.enabled": on } });
  if (options.enabled !== false) await turn(true);

  const head: Record<string, string> = { "src/new.ts": jaccard("similarity"), "src/old.ts": UNRELATED + jaccard("tokenOverlap") };
  const github = { head, added: ["src/new.ts"], error: null as Error | null, downloads: 0 };
  const prompts: any[] = [];
  setReviewRuntime({
    github: () => ({
      getPullRequestDiff: async () => {
        if (github.error) throw github.error;
        return github.added.map(path => newFile(path, head[path]!)).join("");
      },
      getFileContent: async (_o: string, _r: string, path: string) => head[path] === undefined ? { kind: "missing", path } : { kind: "text", path, sha: "s", size: head[path]!.length, text: head[path] },
      sourceArchive: async () => { github.downloads++; return tarball(head); },
    }) as any,
    llmFetch: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      const { pairs } = JSON.parse(body.messages.at(-1).content);
      prompts.push(pairs);
      const ids = pairs.map((p: any) => p.id);
      const results = options.answer ? options.answer(ids) : ids.map((id: string) => ({ id, verdict: "repeats", reason: "Import tokenOverlap instead." }));
      if (!results) return new Response(JSON.stringify({ error: { message: "no balance" } }), { status: 402 });
      const chunks = [{ id: "c", model: "test-model", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "submit_repeats", arguments: JSON.stringify({ results }) } }] } }] },
        { id: "c", model: "test-model", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }];
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    },
  });
  /** A completed round of pull request 7. */
  const review = async (headSha = HEAD_SHA) => {
    const reviewId = await insert(shard, "reviews", { repoId, prNumber: 7, prTitle: "Change", prAuthor: "ana", baseSha: BASE_SHA, headSha, trigger: "opened", status: "publishing",
      filesChanged: 1, filesReviewed: 1, filesSkipped: 0, findingsPosted: 0, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, estimatedUsd: 0, estimatedPlanCredits: 0, startedAt: Date.now() });
    await call("reviews:markStatus", { reviewId, status: "completed", verdict: "approve" });
    return reviewId;
  };
  const get = (reviewId: string) => call("reviews:get", { reviewId });
  const settled = async (reviewId: string) => {
    for (let i = 0; i < 400; i++) {
      const value = await get(reviewId);
      if (value.repeats?.status !== "pending") return value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("the check never settled");
  };
  const rows = async (table: string): Promise<any[]> => {
    const res: any = await (await SELF.fetch(`${BASE}/api/_ember/data/list?shard=${encodeURIComponent(shard)}&table=${table}&limit=50`, { headers: ADMIN })).json();
    return res.value.page ?? res.value.rows ?? res.value;
  };
  return { shard, call, github, prompts, review, get, settled, rows, turn };
}

afterEach(() => setReviewRuntime(null));

describe("repeated functions", () => {
  it("reports the function the repository already had, without touching the review", async () => {
    const t = await setup();
    const { review, findings, repeats } = await t.settled(await t.review());
    expect(repeats).toEqual({ status: "checked", unsettled: 0, repeats: [{ reason: "Import tokenOverlap instead.",
      added: { name: "similarity", path: "src/new.ts", line: 1, endLine: 7 }, existing: { name: "tokenOverlap", path: "src/old.ts", line: 6, endLine: 12 } }] });
    expect(review).toMatchObject({ verdict: "approve", findingsPosted: 0 });
    expect(findings).toEqual([]);
    expect(t.prompts).toMatchObject([[{ added: { code: jaccard("similarity").trimEnd() }, existing: { code: jaccard("tokenOverlap").trimEnd() } }]]);
    expect(JSON.stringify(await t.rows("repeatChecks"))).not.toContain("shared");
    expect(await t.rows("usageLedger")).toMatchObject([{ stage: "repeats" }]);

    await t.turn(false);
    expect((await t.get(review._id)).repeats).toBeUndefined();
  });

  it("asks nothing again in a later round while the code is the same", async () => {
    const t = await setup();
    await t.settled(await t.review());
    const second = await t.settled(await t.review("b".repeat(40)));
    expect(second.repeats.repeats).toHaveLength(1);
    expect(t.prompts).toHaveLength(1);
    t.github.head["src/new.ts"] = jaccard("similarity").replace("let shared = 0;", "let shared = 0; // counted once");
    await t.settled(await t.review("c".repeat(40)));
    expect(t.prompts).toHaveLength(2);
  });

  it("calls no model without a similar function, and downloads nothing without a new one", async () => {
    const t = await setup();
    t.github.head["src/old.ts"] = UNRELATED;
    expect((await t.settled(await t.review())).repeats).toBeUndefined();
    expect(t.github.downloads).toBe(1);
    t.github.added = [];
    expect((await t.settled(await t.review("b".repeat(40)))).repeats).toBeUndefined();
    expect(t.github.downloads).toBe(1);
    expect(t.prompts).toEqual([]);
    expect((await t.rows("repeatChecks")).map(r => r.status)).toEqual(["checked", "checked"]);
  });

  it("is off by default, and silent about what the model calls different", async () => {
    const off = await setup({ enabled: false });
    await off.review();
    expect(await off.rows("repeatChecks")).toEqual([]);
    const t = await setup({ answer: ids => ids.map(id => ({ id, verdict: "different", reason: "Another rule." })) });
    expect((await t.settled(await t.review())).repeats).toBeUndefined();
    expect(t.prompts).toHaveLength(1);
  });

  it("says when it could not compare", async () => {
    const failed = await setup({ answer: () => null });
    expect((await failed.settled(await failed.review())).repeats).toEqual({ status: "unavailable", repeats: [], unsettled: 0 });
    const alone = await setup({ endpoint: false });
    expect((await alone.settled(await alone.review())).repeats).toMatchObject({ status: "unavailable" });
    const t = await setup();
    t.github.error = new GitHubApiError({ message: "Not Found", status: 404, code: "not_found" });
    expect((await t.settled(await t.review())).repeats).toMatchObject({ status: "unavailable" });

    // A network failure waits for another attempt; a newer round takes over, and the old answer is dropped.
    t.github.error = new Error("GitHub is down");
    const first = await t.review("b".repeat(40));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect((await t.get(first)).repeats).toMatchObject({ status: "pending" });
    t.github.error = null;
    expect((await t.settled(await t.review("c".repeat(40)))).repeats.repeats).toHaveLength(1);
    await post("/api/_ember/run", { fn: "repeats:scan", args: { reviewId: first, attempt: 1 }, shard: t.shard });
    expect((await t.get(first)).repeats).toBeUndefined();
  });

  it("takes only one clear answer per pair", () => {
    const row = { id: "a", verdict: "repeats", reason: " Use\n the other. " };
    expect(parseRepeats([row], ["a", "b"])).toEqual([{ id: "a", same: true, reason: "Use the other." }]);
    for (const bad of [[row, row], [{ ...row, verdict: "maybe" }], [{ ...row, reason: "" }], [{ ...row, id: "z" }], null, "x"]) expect(parseRepeats(bad, ["a"])).toEqual([]);
  });
});
