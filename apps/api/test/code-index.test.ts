import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { indexArchive } from "../src/crossrepo/indexArchive.ts";
import { readArchive } from "../src/crossrepo/tar.ts";
import { GitHubApiError, GitHubClient } from "../src/github/client.ts";
import { signGitHubPayload } from "../src/github/signature.ts";
import { setReviewRuntime } from "../src/review/runtime.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const encode = (text: string) => new TextEncoder().encode(text);

/** One entry of a tar archive. */
function entry(path: string, body: string, type = "0"): Uint8Array {
  const data = encode(body);
  const out = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
  out.set(encode(path.slice(0, 100)), 0);
  out.set(encode(data.length.toString(8).padStart(11, "0")), 124);
  out.set(encode(type), 156);
  out.set(encode("ustar\0"), 257);
  out.set(data, 512);
  return out;
}
const pax = (path: string) => {
  const rest = ` path=${path}\n`;
  let length = encode(rest).length;
  while (String(length).length + encode(rest).length !== length) length = String(length).length + encode(rest).length;
  return entry("pax", `${length}${rest}`, "x");
};
/** The stream GitHub serves: gzip, in chunks that never line up with the blocks. */
function archive(parts: Uint8Array[], end = true): ReadableStream<Uint8Array> {
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0) + (end ? 1024 : 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(sent, (sent += 333)));
    },
  }).pipeThrough(new CompressionStream("gzip") as any);
}
const tarball = (files: Record<string, string>) => archive([entry("pax_global_header", "52 comment=x", "g"), entry("org-app-abc/", "", "5"), ...Object.entries(files).map(([path, body]) => entry(`org-app-abc/${path}`, body))]);

async function paths(stream: ReadableStream<Uint8Array>, limits = { maxFileBytes: 1_000, maxTotalBytes: 1_000_000 }) {
  const out: [string, string | null][] = [];
  for await (const file of readArchive(stream, { want: path => path.endsWith(".ts"), ...limits })) out.push([file.path, file.bytes && new TextDecoder().decode(file.bytes)]);
  return out;
}

describe("source archive", () => {
  it("reads files of any path length, skips the rest and names the ones over the limit", async () => {
    const long = `src/${"deep/".repeat(40)}é.ts`;
    expect(await paths(archive([
      entry("root/", "", "5"), entry("root/a.ts", "one"), entry("root/b.md", "x".repeat(700)), pax(`root/${long}`), entry("root/cut", "two"),
      entry("root/link.ts", "", "2"), entry("root/big.ts", "y".repeat(1_001)), entry("root/z.ts", "z".repeat(1_000)),
    ]))).toEqual([["a.ts", "one"], [long, "two"], ["big.ts", null], ["z.ts", "z".repeat(1_000)]]);
  });

  it("refuses an archive that was cut or is too large", async () => {
    await expect(paths(archive([entry("root/a.ts", "one")], false))).rejects.toThrow("ended early");
    await expect(paths(archive([entry("root/a.md", "x".repeat(9_000))]), { maxFileBytes: 10, maxTotalBytes: 5_000 })).rejects.toMatchObject({ code: "too_large" });
    await expect(indexArchive(tarball({ "a.ts": "", "b.ts": "" }), { sha: "s", exports: true, imports: true, maxFiles: 1 })).rejects.toMatchObject({ code: "too_large" });
  });
});

describe("GitHub client", () => {
  const client = (answer: (url: string, init: RequestInit) => Response) => new GitHubClient({ auth: { token: "secret" }, fetch: async (url, init) => answer(url, init ?? {}) });

  it("downloads from GitHub's archive host without the token and nowhere else", async () => {
    const seen: string[] = [];
    const ok = client((url, init) => {
      const request = new Request(url, init);
      seen.push(`${request.url} ${request.headers.get("authorization")}`);
      return url.includes("api.github.com") ? Response.redirect("https://codeload.github.com/o/r/legacy.tar.gz/abc?token=short", 302) : new Response("gz");
    });
    expect(await new Response(await ok.sourceArchive("o", "r", "abc")).text()).toBe("gz");
    expect(seen).toEqual(["https://api.github.com/repos/o/r/tarball/abc Bearer secret", "https://codeload.github.com/o/r/legacy.tar.gz/abc?token=short null"]);
    for (const location of ["https://codeload.github.com.evil.dev/x", "http://codeload.github.com/x", "https://evil.dev/"]) {
      await expect(client(() => Response.redirect(location, 302)).sourceArchive("o", "r", "abc")).rejects.toThrow("unexpected");
    }
  });

  it("tells lost access from a rate limit, and never shows the download link", async () => {
    await expect(client(() => new Response("{}", { status: 404 })).sourceArchive("o", "r", "abc")).rejects.toMatchObject({ code: "not_found", status: 404 });
    await expect(client(() => Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403 })).sourceArchive("o", "r", "abc")).rejects.toMatchObject({ code: "rate_limited" });
    const expired = client(url => (url.includes("api.") ? Response.redirect("https://codeload.github.com/x?token=short", 302) : new Response("", { status: 404 })));
    const error = await expired.sourceArchive("o", "r", "abc").catch(e => e);
    expect(error).toMatchObject({ code: "network_error" });
    expect(String(error)).not.toContain("short");
  });

  it("finds the head of the default branch", async () => {
    expect(await client(() => Response.json([{ sha: "abc" }])).headCommit("o", "r")).toBe("abc");
    expect(await client(() => Response.json({ message: "Git Repository is empty." }, { status: 409 })).headCommit("o", "r")).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------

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

let seq = 0;
const FILES = {
  "package.json": JSON.stringify({ name: "@acme/app", version: "1.0.0", main: "./src/index.ts", dependencies: { "@acme/lib": "^2.0.0" } }),
  "src/index.ts": 'import { one as uno } from "@acme/lib";\nexport const app = uno;\nconst PRIVATE_TEXT = "do not keep";',
  "node_modules/x/index.ts": "export const x = 1;",
  "broken/package.json": "{",
};

async function setup() {
  const org = `index-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const githubRepoId = 980_000 + seq;
  const installation = 990_000 + seq;
  const fullName = `${org}/app`;
  await insert("global:main", "installations", { githubInstallationId: installation, accountLogin: org, accountType: "Organization", orgShardKey: org, suspended: false, updatedAt: 1 });
  await insert("global:main", "repoDirectory", { fullName, githubRepoId, githubInstallationId: installation, orgShardKey: org, updatedAt: 1 });
  const repoId = await insert(shard, "repositories", { githubRepoId, owner: org, name: "app", fullName, defaultBranch: "main", enabled: true, autoReview: true, timeBudgetSeconds: 300, updatedAt: 1 });
  const github = { sha: "a".repeat(40), files: FILES as Record<string, string>, error: null as Error | null, downloads: 0 };
  setReviewRuntime({
    llmFetch: async () => { throw new Error("no model call expected"); },
    github: () => ({
      headCommit: async () => { if (github.error) throw github.error; return github.sha; },
      sourceArchive: async () => { github.downloads++; return tarball(github.files); },
    }) as any,
  });
  const member = (fn: string, args: unknown = {}, as = org) => post("/api/_ember/run", { fn: `codeIndex:${fn}`, args, shard, as: { subject: "ana", claims: { org: as } } });
  const call = async (fn: string, args: unknown = {}) => {
    const result = await member(fn, args);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return result.value;
  };
  const row = async () => (await call("list"))[0];
  const until = async (status: string, sha?: string) => {
    for (let i = 0; i < 100; i++) {
      const current = await row();
      if (current?.status === status && (sha === undefined || current.sha === sha)) return current;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`never ${status}: ${JSON.stringify(await row())}`);
  };
  const stored = async () => {
    const { objects } = await (env as any).EMBER_FILES.list({ prefix: `code-index/${org}/` });
    return objects.map((o: { key: string }) => o.key) as string[];
  };
  const settle = async (count: number) => {
    for (let i = 0; i < 100 && (await stored()).length !== count; i++) await new Promise(resolve => setTimeout(resolve, 50));
    expect(await stored()).toHaveLength(count);
  };
  const push = async (ref = "refs/heads/main") => {
    const body = JSON.stringify({ ref, after: github.sha, commits: [{ id: github.sha, message: "Change" }],
      repository: { id: githubRepoId, full_name: fullName, default_branch: "main" }, installation: { id: installation, account: { login: org, type: "Organization" } } });
    const result = await SELF.fetch(BASE + "/webhooks/github", { method: "POST", body, headers: { "content-type": "application/json", "x-github-event": "push",
      "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": await signGitHubPayload("whsec_test_prunae", body) } });
    return (await result.json() as { dispatch: unknown }).dispatch;
  };
  const both = { repoId, exports: true, imports: true };
  return { org, shard, repoId, githubRepoId, github, member, call, row, until, stored, settle, push, both };
}

afterEach(() => setReviewRuntime(null));

describe("package index", () => {
  it("indexes a picked repository: names, uses and counts, but no code", async () => {
    const t = await setup();
    expect(await t.push()).toEqual({ kind: "ignored", reason: "no_correction" });
    expect(await t.call("list")).toEqual([]);
    await t.call("setRoles", t.both);
    expect(await t.until("ready")).toMatchObject({ sha: t.github.sha, exports: true, imports: true, counts: { files: 3, packages: 1, names: 1, uses: 1, skipped: 1 } });
    const [key] = await t.stored();
    const text = await (await (env as any).EMBER_FILES.get(key)).text();
    expect(text).not.toContain("do not keep");
    expect(JSON.parse(text)).toEqual({
      version: 1, sha: t.github.sha, skipped: ["broken/package.json"],
      packages: [{ name: "@acme/app", version: "1.0.0", manifest: "package.json", entries: [{ subpath: ".", path: "src/index.ts", partial: false, names: [{ name: "app", path: "src/index.ts", line: 2 }] }] }],
      uses: [{ package: "@acme/lib", subpath: ".", name: "one", local: "uno", path: "src/index.ts", line: 1 }],
      manifests: [{ path: "package.json", dependencies: { "@acme/lib": "^2.0.0" } }], unresolved: [],
    });
    // The answer to a member has no path, package or name in it.
    expect(JSON.stringify(await t.call("list"))).not.toMatch(/acme|src\//);
  });

  it("drops what a role no longer asks for, and everything when none is left", async () => {
    const t = await setup();
    await t.call("setRoles", t.both);
    await t.until("ready");
    await t.call("setRoles", { ...t.both, imports: false });
    expect(await t.until("ready")).toMatchObject({ imports: false, counts: { uses: 0 } });
    await t.settle(1);
    expect(await (await (env as any).EMBER_FILES.get((await t.stored())[0])).json()).not.toHaveProperty("uses");
    await t.call("setRoles", { ...t.both, exports: false, imports: false });
    expect(await t.call("list")).toEqual([]);
    await t.settle(0);
  });

  it("ignores a run that ends after a newer one was asked for, and deletes what it stored", async () => {
    const t = await setup();
    await t.call("setRoles", t.both);
    await t.until("ready");
    await t.call("setRoles", { ...t.both, imports: false });
    await t.until("ready");
    await t.settle(1);
    const [latest] = await t.stored();
    const { _id, run } = await ok("/api/_ember/run", { fn: "testSeed:codeIndex", args: {}, shard: t.shard });
    const counts = { files: 1, packages: 9, names: 9, uses: 9, skipped: 0 };
    const finish = (n: number) => ok("/api/_ember/run", { fn: "codeIndex:finish", args: { id: _id, run: n, outcome: { kind: "stored", sha: "late", counts } }, shard: t.shard });
    await (env as any).EMBER_FILES.put(latest!.replace(`/${run}.json`, `/${run - 1}.json`), "{}");
    await finish(run - 1);
    // The latest one told twice, as a repeated delivery does.
    await finish(run);
    await t.settle(1);
    expect(await t.stored()).toEqual([latest]);
    expect(await t.row()).toMatchObject({ status: "ready", sha: t.github.sha, counts: { packages: 1, uses: 0 } });
  });

  it("follows pushes to the default branch only, and downloads nothing when the head did not move", async () => {
    const t = await setup();
    await t.call("setRoles", t.both);
    const { _id, run } = await t.until("ready").then(async () => (await ok("/api/_ember/run", { fn: "testSeed:codeIndex", args: {}, shard: t.shard })));
    expect(await t.push("refs/heads/other")).toEqual({ kind: "ignored", reason: "not_default_branch" });
    expect(await t.push()).toEqual({ kind: "index" });
    expect(await t.row()).toMatchObject({ status: "queued", sha: t.github.sha });
    // The delay before a pushed run, skipped.
    const build = (n: number) => ok("/api/_ember/run", { fn: "codeIndex:build", args: { id: _id, run: run + n, force: false, attempt: 0 }, shard: t.shard });
    await build(1);
    expect(await t.row()).toMatchObject({ status: "ready" });
    expect(t.github.downloads).toBe(1);
    t.github.sha = "b".repeat(40);
    await t.push();
    await build(2);
    expect(await t.row()).toMatchObject({ status: "ready", sha: "b".repeat(40) });
    expect(t.github.downloads).toBe(2);
    await t.settle(1);
  });

  it("keeps the last index through a failure, and deletes it when access is lost", async () => {
    const t = await setup();
    await t.call("setRoles", t.both);
    await t.until("ready");
    t.github.files = { "a.ts": "x".repeat(10) };
    const { _id, run } = await ok("/api/_ember/run", { fn: "testSeed:codeIndex", args: {}, shard: t.shard });
    t.github.error = new Error("GitHub is down");
    await t.call("refresh", { repoId: t.repoId });
    // The last attempt.
    await ok("/api/_ember/run", { fn: "codeIndex:build", args: { id: _id, run: run + 1, force: true, attempt: 2 }, shard: t.shard });
    expect(await t.row()).toMatchObject({ status: "failed", error: "internal_error", sha: t.github.sha });
    await t.settle(1);
    t.github.error = new GitHubApiError({ message: "Not Found", status: 404, code: "not_found" });
    await t.call("refresh", { repoId: t.repoId });
    const lost = await t.until("failed");
    for (let i = 0; i < 100 && (await t.row()).error !== "no_access"; i++) await new Promise(resolve => setTimeout(resolve, 50));
    expect(lost).toBeTruthy();
    expect(await t.row()).toMatchObject({ status: "failed", error: "no_access" });
    expect(await t.row()).not.toHaveProperty("sha");
    await t.settle(0);
  });

  it("forgets a repository that leaves the GitHub App, and refuses it and other organizations", async () => {
    const t = await setup();
    await t.call("setRoles", t.both);
    await t.until("ready");
    expect((await t.member("list", {}, "someone-else")).ok).toBe(false);
    await ok("/api/_ember/run", { fn: "repos:disableByGithubIds", args: { githubRepoIds: [t.githubRepoId] }, shard: t.shard });
    expect(await t.call("list")).toEqual([]);
    await t.settle(0);
    expect((await t.member("setRoles", t.both)).ok).toBe(false);
    expect((await t.member("refresh", { repoId: t.repoId })).ok).toBe(false);
    expect(await t.push()).toEqual({ kind: "ignored", reason: "no_correction" });
  });
});
