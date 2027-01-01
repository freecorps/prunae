// Warning about pull requests that remove what other indexed repositories import.
import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { GitHubApiError } from "../src/github/client.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const originalFetch = globalThis.fetch;
const [OLD, MAIN, HEAD] = ["a", "b", "c"].map(c => c.repeat(40)) as [string, string, string];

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

async function post(path: string, body: unknown): Promise<any> {
  return (await SELF.fetch(BASE + path, { method: "POST", headers: ADMIN, body: JSON.stringify(body) })).json();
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
async function poll<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 100 && !done(value); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    value = await read();
  }
  expect(done(value), JSON.stringify(value)).toBe(true);
  return value;
}

const MANIFEST = JSON.stringify({ name: "@acme/lib", main: "./src/index.ts" });
const lib = (source: string) => ({ "package.json": MANIFEST, "src/index.ts": source });
const app = (source: string) => ({ "package.json": JSON.stringify({ private: true, dependencies: { "@acme/lib": "^1.0.0" } }), "src/secret-place.ts": source });
let seq = 0;

async function setup() {
  const org = `alerts-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const installation = 890_000 + seq;
  await insert("global:main", "installations", { githubInstallationId: installation, accountLogin: org, accountType: "Organization", orgShardKey: org, suspended: false, updatedAt: 1 });
  const ids: Record<string, string> = {};
  const numbers: Record<string, number> = {};
  for (const [i, name] of ["lib", "app", "hidden"].entries()) {
    const githubRepoId = (numbers[name] = 880_000 + seq * 10 + i);
    const fullName = `${org}/${name}`;
    await insert("global:main", "repoDirectory", { fullName, githubRepoId, githubInstallationId: installation, orgShardKey: org, updatedAt: 1 });
    ids[name] = await insert(shard, "repositories", { githubRepoId, owner: org, name, fullName, defaultBranch: "main", enabled: true, autoReview: true, timeBudgetSeconds: 300, updatedAt: 1 });
  }
  const USE = 'import { used } from "@acme/lib";\nused();';
  const github = {
    /** Files per `repository@sha`. */
    trees: {
      [`lib@${OLD}`]: lib("export const used = 1;\nexport const idle = 1;"),
      // `newer` was added to the default branch after the pull request left it.
      [`lib@${MAIN}`]: lib("export const used = 1;\nexport const idle = 1;\nexport const newer = 1;"),
      [`lib@${HEAD}`]: lib("export const other = 1;"),
      [`app@${MAIN}`]: app(USE), [`hidden@${MAIN}`]: app(USE + '\nimport { newer } from "@acme/lib";'),
    } as Record<string, Record<string, string>>,
    mergeBase: OLD, changed: ["src/index.ts"], error: null as Error | null, downloads: [] as string[],
  };
  setReviewRuntime({
    llmFetch: async () => { throw new Error("no model call expected"); },
    github: () => ({
      headCommit: async () => MAIN,
      compareCommits: async () => {
        if (github.error) throw github.error;
        return { mergeBaseSha: github.mergeBase, files: github.changed.map(filename => ({ filename, previousFilename: null })) };
      },
      sourceArchive: async (_: string, name: string, sha: string) => {
        github.downloads.push(`${name}@${sha}`);
        return tarball(github.trees[`${name}@${sha}`]!);
      },
    }) as any,
  });
  const as = { subject: "ana", claims: { org } };
  const member = (fn: string, args: unknown = {}) => ok("/api/_ember/run", { fn, args, shard, as });
  const pick = async (name: string, exports: boolean, imports: boolean) => {
    await member("codeIndex:setRoles", { repoId: ids[name], exports, imports });
    if (exports || imports) await poll(() => member("codeIndex:list"), rows => rows.every((r: any) => r.status === "ready"));
  };
  let pr = 0;
  const review = async (prNumber = ++pr) => {
    const reviewId = await insert(shard, "reviews", { repoId: ids.lib, prNumber, prTitle: "Change", prAuthor: "ana", baseSha: MAIN, headSha: HEAD, trigger: "opened", status: "publishing",
      filesChanged: 1, filesReviewed: 1, filesSkipped: 0, findingsPosted: 0, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, estimatedUsd: 0, estimatedPlanCredits: 0, startedAt: Date.now() });
    await ok("/api/_ember/run", { fn: "reviews:markStatus", args: { reviewId, status: "completed", verdict: "comment" }, shard });
    return reviewId;
  };
  const packages = async (reviewId: string) => (await member("reviews:get", { reviewId })).packages;
  const settled = (reviewId: string) => poll(() => packages(reviewId), p => p?.status !== "pending");
  return { org, shard, ids, numbers, github, member, pick, review, packages, settled };
}

afterEach(() => {
  setReviewRuntime(null);
  globalThis.fetch = originalFetch;
});

describe("alerts between repositories", () => {
  it("counts the uses of what the pull request removed, compared with its merge base", async () => {
    const t = await setup();
    await t.pick("lib", true, false);
    await t.pick("app", false, true);
    await t.pick("hidden", false, true);
    t.github.downloads = [];
    const summary = await t.settled(await t.review());
    // Neither `idle`, which nobody imports, nor `newer`, which the branch never had.
    expect(summary).toEqual({ status: "checked", more: 0, unread: 0, baseSha: OLD, breaks: [{
      index: 0, kind: "name", package: "@acme/lib", subpath: ".", name: "used", certain: true, path: "src/index.ts", line: 1, repositories: 2, uses: 2,
    }] });
    expect(JSON.stringify(summary)).not.toMatch(/secret-place|hidden/);
    expect(t.github.downloads).toEqual([`lib@${OLD}`, `lib@${HEAD}`]);

    // The stored index is at the merge base: only the head is read, and now `newer` is gone too.
    t.github.mergeBase = MAIN;
    t.github.downloads = [];
    expect((await t.settled(await t.review())).breaks.map((b: any) => [b.name, b.uses])).toEqual([["used", 2], ["newer", 1]]);
    expect(t.github.downloads).toEqual([`lib@${HEAD}`]);
  });

  it("names a repository and its lines only to who can open it on GitHub", async () => {
    const t = await setup();
    await t.pick("lib", true, false);
    await t.pick("app", false, true);
    await t.pick("hidden", false, true);
    const reviewId = await t.review();
    await t.settled(reviewId);
    const asked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== "api.github.com") return originalFetch(input, init);
      asked.push(`${url.pathname} ${new Headers(init?.headers).get("authorization")}`);
      // `hidden` answers with another repository, as a name taken over would.
      if (url.pathname.startsWith("/repos/")) return Response.json({ id: url.pathname.endsWith("/app") ? t.numbers.app : 1 });
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    expect(await t.member("packageAlerts:locations", { reviewId })).toEqual({ hidden: 2, repositories: [] });
    expect(asked).toEqual([]);
    expect(await t.member("packageAlerts:locations", { reviewId, githubAccessToken: "ghu_ana" })).toEqual({ hidden: 1, repositories: [
      { fullName: `${t.org}/app`, sha: MAIN, breaks: [{ index: 0, more: 0, uses: [{ path: "src/secret-place.ts", line: 1, range: "^1.0.0" }] }] },
    ] });
    expect(asked.sort()).toEqual([`/repos/${t.org}/app Bearer ghu_ana`, `/repos/${t.org}/hidden Bearer ghu_ana`]);
    // Another organization reaches neither the review nor its lines.
    const other = await post("/api/_ember/run", { fn: "packageAlerts:locations", args: { reviewId, githubAccessToken: "ghu_ana" }, shard: t.shard, as: { subject: "eve", claims: { org: "else" } } });
    expect(other.ok).toBe(false);

    await t.pick("hidden", false, false);
    expect((await t.packages(reviewId)).breaks).toMatchObject([{ repositories: 1, uses: 1 }]);
    await t.pick("app", false, false);
    expect(await t.packages(reviewId)).toBeUndefined();
  });

  it("does nothing without a publisher and a user, and downloads nothing for other files", async () => {
    const t = await setup();
    await t.pick("lib", true, true);
    expect(await t.packages(await t.review())).toBeUndefined();
    await t.pick("app", false, true);
    t.github.downloads = [];
    t.github.changed = ["README.md", "node_modules/x/index.js"];
    expect(await t.settled(await t.review())).toBeUndefined();
    expect(t.github.downloads).toEqual([]);
    await t.pick("lib", false, true);
    t.github.changed = ["src/index.ts"];
    expect(await t.packages(await t.review())).toBeUndefined();
  });

  it("says when it could not compare, and drops the answer about a superseded head", async () => {
    const t = await setup();
    await t.pick("lib", true, false);
    await t.pick("app", false, true);
    t.github.error = new GitHubApiError({ message: "Not Found", status: 404, code: "not_found" });
    expect(await t.settled(await t.review())).toMatchObject({ status: "unavailable", breaks: [] });

    // A network failure waits for the next attempt, and a later review of the same pull request takes over.
    t.github.error = new Error("GitHub is down");
    const first = await t.review(77);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await t.packages(first)).toMatchObject({ status: "pending" });
    t.github.error = null;
    const second = await t.review(77);
    expect(await t.settled(second)).toMatchObject({ status: "checked", breaks: [{ name: "used" }] });
    await ok("/api/_ember/run", { fn: "packageAlerts:run", args: { reviewId: first, attempt: 1 }, shard: t.shard });
    expect(await t.packages(first)).toBeUndefined();
  });

  it("counts a repository whose index is missing as not compared", async () => {
    const t = await setup();
    await t.pick("lib", true, false);
    await t.pick("app", false, true);
    const { objects } = await (env as any).EMBER_FILES.list({ prefix: `code-index/${t.org}/` });
    for (const { key } of objects) {
      if ("uses" in (await (await (env as any).EMBER_FILES.get(key)).json())) await (env as any).EMBER_FILES.delete(key);
    }
    expect(await t.settled(await t.review())).toMatchObject({ status: "checked", breaks: [], unread: 1 });
  });
});
