import { beforeAll, describe, expect, it, vi } from "vitest";
import { GitHubAppAuth, type FetchLike } from "../src/github/auth.ts";
import {
  CHECK_RUN_ANNOTATIONS_PER_REQUEST,
  DIFF_MEDIA_TYPE,
  GitHubApiError,
  GitHubClient,
  PRUNAE_CHECK_RUN_NAME,
  createInstallationClient,
  decodeUtf8Text,
  formatSuggestion,
  parseNextLink,
  type CheckRunAnnotation,
  type GitHubClientOptions,
} from "../src/github/client.ts";

const API = "https://api.github.com";
const NOW_MS = Date.parse("2026-12-16T12:00:00Z");
const TOKEN = "ghs_statictoken123456";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (call: Call, index: number) => Response | Promise<Response>;

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });
}

function headersOf(init: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init.headers).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function harness(handler: Handler, options: Partial<GitHubClientOptions> = {}) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const fetchMock = vi.fn<FetchLike>(async (input, init) => {
    const call: Call = {
      method: init.method ?? "GET",
      url: input,
      headers: headersOf(init),
      body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : null,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  });
  const client = new GitHubClient({
    auth: { token: TOKEN },
    fetch: fetchMock,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => NOW_MS,
    ...options,
  });
  return { client, calls, sleeps, fetchMock };
}

function utf8Base64(text: string, wrap = 60): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return (btoa(binary).match(new RegExp(`.{1,${wrap}}`, "g")) ?? []).join("\n");
}

const pullRequestJson = {
  id: 1,
  node_id: "PR_1",
  number: 7,
  title: "Add feature",
  body: null,
  state: "open",
  draft: false,
  merged: false,
  merged_at: null,
  html_url: "https://github.com/acme/app/pull/7",
  user: { login: "octo", type: "User" },
  base: { ref: "main", sha: "base111", repo: { full_name: "acme/app" } },
  head: { ref: "feat/x", sha: "head222", repo: null },
  labels: [{ name: "bug" }, { name: "api" }],
  additions: 10,
  deletions: 2,
  changed_files: 3,
  commits: 2,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-02T00:00:00Z",
};

function fileJson(name: string, extra: Record<string, unknown> = {}) {
  return { filename: name, status: "modified", additions: 1, deletions: 0, changes: 1, sha: `sha-${name}`, ...extra };
}

function commitJson(sha: string) {
  return {
    sha,
    commit: { message: `commit ${sha}`, author: { name: "Octo", date: "2026-12-01T00:00:00Z" } },
    author: { login: "octo", type: "User" },
    parents: [{ sha: "parent" }],
  };
}

function checkRunJson(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: PRUNAE_CHECK_RUN_NAME,
    head_sha: "head222",
    status: "in_progress",
    conclusion: null,
    html_url: `https://github.com/acme/app/runs/${id}`,
    details_url: null,
    ...extra,
  };
}

// -----------------------------------------------------------------------------------------------------------------

describe("helpers", () => {
  it("parses Link headers", () => {
    expect(
      parseNextLink(
        '<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"',
      ),
    ).toBe("https://api.github.com/x?page=2");
    expect(parseNextLink('<https://api.github.com/x?page=1>; rel="prev"')).toBeNull();
    expect(parseNextLink(null)).toBeNull();
  });

  it("formats committable suggestions with a safe fence", () => {
    expect(formatSuggestion("const a = 1;")).toBe("```suggestion\nconst a = 1;\n```");
    expect(formatSuggestion("x = ```y```\n")).toBe("````suggestion\nx = ```y```\n````");
  });

  it("detects binary content", () => {
    expect(decodeUtf8Text(new Uint8Array([0x68, 0x00, 0x69]))).toBeNull();
    expect(decodeUtf8Text(new Uint8Array([0xff, 0xfe, 0xfd]))).toBeNull();
    expect(decodeUtf8Text(new TextEncoder().encode("ok"))).toBe("ok");
  });
});

describe("read operations", () => {
  it("fetches and maps PR metadata with GitHub headers", async () => {
    const { client, calls } = harness(() => json(pullRequestJson));
    const pr = await client.getPullRequest("acme", "app", 7);
    expect(pr).toMatchObject({
      number: 7,
      body: null,
      state: "open",
      author: { login: "octo", type: "User" },
      base: { ref: "main", sha: "base111", repoFullName: "acme/app" },
      head: { ref: "feat/x", sha: "head222", repoFullName: null },
      labels: ["bug", "api"],
      changedFiles: 3,
    });
    expect(calls[0]!.url).toBe(`${API}/repos/acme/app/pulls/7`);
    expect(calls[0]!.headers).toMatchObject({
      accept: "application/vnd.github+json",
      authorization: `Bearer ${TOKEN}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "prunae",
    });
  });

  it("fetches the unified diff with the diff media type", async () => {
    const diff = "diff --git a/a.ts b/a.ts\n+hi\n";
    const { client, calls } = harness(() => new Response(diff, { status: 200 }));
    expect(await client.getPullRequestDiff("acme", "app", 7)).toBe(diff);
    expect(calls[0]!.headers.accept).toBe(DIFF_MEDIA_TYPE);
    expect(calls[0]!.url).toBe(`${API}/repos/acme/app/pulls/7`);
  });

  it("maps a refused oversized diff to diff_too_large", async () => {
    const { client } = harness(() =>
      json({ message: "Sorry, the diff exceeded the maximum number of lines (20000)" }, { status: 406 }),
    );
    const error = await client.getPullRequestDiff("acme", "app", 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 406, code: "diff_too_large" });
  });

  it("auto-paginates PR files via the Link header", async () => {
    const { client, calls } = harness((call) => {
      const page = new URL(call.url).searchParams.get("page");
      if (page === null) {
        return json([fileJson("a.ts", { patch: "@@ -1 +1 @@" }), fileJson("b.png")], {
          headers: { link: `<${API}/repositories/1/pulls/7/files?per_page=100&page=2>; rel="next"` },
        });
      }
      return json([fileJson("c.ts", { status: "renamed", previous_filename: "old.ts" })]);
    });
    const files = await client.listPullRequestFiles("acme", "app", 7);
    expect(files.map((f) => f.filename)).toEqual(["a.ts", "b.png", "c.ts"]);
    expect(files[0]!.patch).toBe("@@ -1 +1 @@");
    expect(files[1]!.patch).toBeNull();
    expect(files[2]).toMatchObject({ status: "renamed", previousFilename: "old.ts" });
    expect(calls.map((c) => c.url)).toEqual([
      `${API}/repos/acme/app/pulls/7/files?per_page=100`,
      `${API}/repositories/1/pulls/7/files?per_page=100&page=2`,
    ]);
  });

  it("refuses to follow pagination links to another host", async () => {
    const { client, calls } = harness(() =>
      json([fileJson("a.ts")], { headers: { link: '<https://evil.example/steal?page=2>; rel="next"' } }),
    );
    await expect(client.listPullRequestFiles("acme", "app", 7)).rejects.toMatchObject({ code: "invalid_response" });
    expect(calls).toHaveLength(1);
  });

  it("stops at the pagination cap", async () => {
    const { client } = harness(
      (call) =>
        json([fileJson("a.ts")], {
          headers: { link: `<${API}/repos/acme/app/pulls/7/files?page=${call.url.length}>; rel="next"` },
        }),
      { maxPages: 2 },
    );
    await expect(client.listPullRequestFiles("acme", "app", 7)).rejects.toThrow(/2-page pagination limit/);
  });

  it("auto-paginates commits and issue comments", async () => {
    const { client } = harness((call) => {
      const url = new URL(call.url);
      const second = url.searchParams.get("page") === "2";
      if (url.pathname.endsWith("/commits")) {
        return second
          ? json([commitJson("c3")])
          : json([commitJson("c1"), commitJson("c2")], {
              headers: { link: `<${API}${url.pathname}?page=2>; rel="next"` },
            });
      }
      const comment = (id: number) => ({
        id,
        node_id: `IC_${id}`,
        body: `comment ${id}`,
        user: { login: "prunae[bot]", type: "Bot" },
        html_url: `https://github.com/acme/app/pull/7#issuecomment-${id}`,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      });
      return second
        ? json([comment(2)])
        : json([comment(1)], { headers: { link: `<${API}${url.pathname}?page=2>; rel="next"` } });
    });
    const commits = await client.listPullRequestCommits("acme", "app", 7);
    expect(commits.map((c) => c.sha)).toEqual(["c1", "c2", "c3"]);
    expect(commits[0]).toMatchObject({ message: "commit c1", authorLogin: "octo", parents: ["parent"] });
    const comments = await client.listIssueComments("acme", "app", 7);
    expect(comments.map((c) => c.id)).toEqual([1, 2]);
    expect(comments[0]!.author).toEqual({ login: "prunae[bot]", type: "Bot" });
  });

  it("compares commits as JSON and as a unified diff", async () => {
    const { client, calls } = harness((call) =>
      call.headers.accept === DIFF_MEDIA_TYPE
        ? new Response("diff --git a/x b/x\n")
        : json({
            status: "ahead",
            ahead_by: 2,
            behind_by: 0,
            total_commits: 2,
            merge_base_commit: { sha: "base111" },
            commits: [commitJson("n1"), commitJson("n2")],
            files: [fileJson("x.ts", { patch: "@@" })],
          }),
    );
    const comparison = await client.compareCommits("acme", "app", "base111", "head222");
    expect(comparison).toMatchObject({ status: "ahead", aheadBy: 2, mergeBaseSha: "base111", totalCommits: 2 });
    expect(comparison.commits.map((c) => c.sha)).toEqual(["n1", "n2"]);
    expect(comparison.files[0]!.filename).toBe("x.ts");
    expect(await client.compareCommitsDiff("acme", "app", "release/1.0", "head222")).toBe("diff --git a/x b/x\n");
    expect(calls[0]!.url).toBe(`${API}/repos/acme/app/compare/base111...head222?per_page=100`);
    expect(calls[1]!.url).toBe(`${API}/repos/acme/app/compare/release/1.0...head222`);
  });

  it("decodes UTF-8 base64 file contents and returns null on 404", async () => {
    const text = "héllo wörld 🌍\nlinha 2 — ção\n";
    const { client, calls } = harness((call) =>
      call.url.includes("missing")
        ? json({ message: "Not Found" }, { status: 404 })
        : json({ type: "file", path: "src/ã b.ts", sha: "blob1", size: 30, encoding: "base64", content: utf8Base64(text) }),
    );
    const file = await client.getFileContent("acme", "app", "src/ã b.ts", "head222");
    expect(file).toEqual({ kind: "text", path: "src/ã b.ts", sha: "blob1", size: 30, text });
    expect(calls[0]!.url).toBe(`${API}/repos/acme/app/contents/src/%C3%A3%20b.ts?ref=head222`);
    expect(await client.getFileText("acme", "app", "src/ã b.ts", "head222")).toBe(text);
    expect(await client.getFileContent("acme", "app", "missing.ts", "head222")).toBeNull();
    expect(await client.getFileText("acme", "app", "missing.ts", "head222")).toBeNull();
  });

  it("handles binary, oversized, >1MB blob fallback and non-file contents", async () => {
    const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x00, 0x01));
    const { client, calls } = harness((call) => {
      const path = new URL(call.url).pathname;
      if (path.endsWith("logo.png")) {
        return json({ type: "file", path: "logo.png", sha: "b1", size: 6, encoding: "base64", content: png });
      }
      if (path.endsWith("huge.json")) {
        return json({ type: "file", path: "huge.json", sha: "b2", size: 5_000_000, encoding: "none", content: "" });
      }
      if (path.endsWith("big.ts")) {
        return json({ type: "file", path: "big.ts", sha: "b3", size: 1_500_000, encoding: "none", content: "" });
      }
      if (path.endsWith("/git/blobs/b3")) {
        return json({ sha: "b3", size: 1_500_000, encoding: "base64", content: utf8Base64("export {};\n") });
      }
      if (path.endsWith("/contents/src")) return json([{ type: "file", path: "src/a.ts" }]);
      return json({ type: "submodule", path: "vendor/lib", sha: "s" });
    }, { maxFileBytes: 2_000_000 });

    const binary = await client.getFileContent("acme", "app", "logo.png", "main");
    expect(binary?.kind).toBe("binary");
    if (binary?.kind === "binary") expect(Array.from(binary.bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(await client.getFileText("acme", "app", "logo.png", "main")).toBeNull();

    expect(await client.getFileContent("acme", "app", "huge.json", "main")).toEqual({
      kind: "too_large",
      path: "huge.json",
      sha: "b2",
      size: 5_000_000,
    });
    expect(await client.getFileContent("acme", "app", "big.ts", "main")).toMatchObject({
      kind: "text",
      text: "export {};\n",
    });
    expect(calls.some((c) => c.url.endsWith("/repos/acme/app/git/blobs/b3"))).toBe(true);
    expect(await client.getFileContent("acme", "app", "src", "main")).toEqual({
      kind: "not_file",
      path: "src",
      type: "dir",
    });
    expect(await client.getFileContent("acme", "app", "vendor/lib", "main")).toMatchObject({
      kind: "not_file",
      type: "submodule",
    });
  });

  it("fetches a recursive git tree", async () => {
    const { client, calls } = harness(() =>
      json({
        sha: "tree1",
        truncated: false,
        tree: [
          { path: "src", mode: "040000", type: "tree", sha: "t2" },
          { path: "src/a.ts", mode: "100644", type: "blob", sha: "b1", size: 12 },
        ],
      }),
    );
    const tree = await client.getRepoTree("acme", "app", "head222");
    expect(tree.entries).toEqual([
      { path: "src", mode: "040000", type: "tree", sha: "t2", size: null },
      { path: "src/a.ts", mode: "100644", type: "blob", sha: "b1", size: 12 },
    ]);
    expect(calls[0]!.url).toBe(`${API}/repos/acme/app/git/trees/head222?recursive=1`);
    await client.getRepoTree("acme", "app", "head222", false);
    expect(calls[1]!.url).toBe(`${API}/repos/acme/app/git/trees/head222`);
  });
});

describe("GraphQL review threads", () => {
  const comment = (n: number, replyTo: number | null = null) => ({
    id: `C_${n}`,
    databaseId: n,
    body: `comment ${n}`,
    createdAt: "2026-12-01T00:00:00Z",
    url: `https://github.com/acme/app/pull/7#discussion_r${n}`,
    author: { login: n === 1 ? "prunae" : "octo", __typename: n === 1 ? "Bot" : "User" },
    replyTo: replyTo === null ? null : { databaseId: replyTo },
  });

  it("lists threads across thread and nested comment pages", async () => {
    const { client, calls } = harness((call) => {
      const body = call.body as { query: string; variables: Record<string, unknown> };
      if (body.query.includes("PrunaeReviewThreadComments")) {
        return json({
          data: {
            node: {
              comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [comment(3, 1)] },
            },
          },
        });
      }
      const firstPage = body.variables.after === null;
      return json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: firstPage, endCursor: firstPage ? "cursor1" : null },
                nodes: firstPage
                  ? [
                      {
                        id: "T_1",
                        path: "src/a.ts",
                        line: 12,
                        startLine: 10,
                        originalLine: 12,
                        originalStartLine: 10,
                        diffSide: "RIGHT",
                        isResolved: false,
                        isOutdated: false,
                        resolvedBy: null,
                        comments: {
                          pageInfo: { hasNextPage: true, endCursor: "c-cursor" },
                          nodes: [comment(1), comment(2, 1)],
                        },
                      },
                    ]
                  : [
                      {
                        id: "T_2",
                        path: "src/b.ts",
                        line: null,
                        startLine: null,
                        originalLine: 4,
                        originalStartLine: null,
                        diffSide: "LEFT",
                        isResolved: true,
                        isOutdated: true,
                        resolvedBy: { login: "octo" },
                        comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [comment(9)] },
                      },
                    ],
              },
            },
          },
        },
      });
    });

    const threads = await client.listReviewThreads("acme", "app", 7);
    expect(threads).toHaveLength(2);
    expect(threads[0]).toMatchObject({ id: "T_1", path: "src/a.ts", line: 12, startLine: 10, isResolved: false });
    expect(threads[0]!.comments.map((c) => c.databaseId)).toEqual([1, 2, 3]);
    expect(threads[0]!.comments[0]).toMatchObject({ authorLogin: "prunae", authorType: "Bot", replyToDatabaseId: null });
    expect(threads[0]!.comments[2]!.replyToDatabaseId).toBe(1);
    expect(threads[1]).toMatchObject({
      id: "T_2",
      line: null,
      diffSide: "LEFT",
      isResolved: true,
      isOutdated: true,
      resolvedByLogin: "octo",
    });

    expect(calls.every((c) => c.url === `${API}/graphql` && c.method === "POST")).toBe(true);
    const variables = calls.map((c) => (c.body as { variables: Record<string, unknown> }).variables);
    expect(variables[0]).toEqual({ owner: "acme", repo: "app", number: 7, after: null });
    expect(variables[1]).toEqual({ id: "T_1", after: "c-cursor" });
    expect(variables[2]).toEqual({ owner: "acme", repo: "app", number: 7, after: "cursor1" });
  });

  it("resolves and unresolves threads", async () => {
    const { client, calls } = harness((call) => {
      const { query } = call.body as { query: string };
      return query.includes("unresolveReviewThread")
        ? json({ data: { unresolveReviewThread: { thread: { id: "T_1", isResolved: false } } } })
        : json({ data: { resolveReviewThread: { thread: { id: "T_1", isResolved: true } } } });
    });
    expect(await client.resolveReviewThread("T_1")).toEqual({ id: "T_1", isResolved: true });
    expect(await client.unresolveReviewThread("T_1")).toEqual({ id: "T_1", isResolved: false });
    expect((calls[0]!.body as { variables: unknown }).variables).toEqual({ threadId: "T_1" });
  });

  it("surfaces GraphQL errors and missing PRs as typed errors", async () => {
    const { client } = harness((call) => {
      const { variables } = call.body as { variables: Record<string, unknown> };
      return variables.number === 404
        ? json({ data: { repository: { pullRequest: null } } })
        : json({ data: null, errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
    });
    await expect(client.listReviewThreads("acme", "app", 404)).rejects.toMatchObject({ code: "not_found" });
    await expect(client.resolveReviewThread("T_x")).rejects.toMatchObject({
      code: "graphql_error",
      message: expect.stringContaining("Resource not accessible") as unknown,
    });
  });

  it("retries GraphQL RATE_LIMITED errors using x-ratelimit-reset", async () => {
    const resetSeconds = Math.floor(NOW_MS / 1000) + 5;
    const { client, sleeps } = harness((_call, index) =>
      index === 0
        ? json(
            { errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
            { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) } },
          )
        : json({ data: { resolveReviewThread: { thread: { id: "T_1", isResolved: true } } } }),
    );
    expect(await client.resolveReviewThread("T_1")).toEqual({ id: "T_1", isResolved: true });
    expect(sleeps).toEqual([5_000 + 1_000]);
  });

  it("derives the GHES GraphQL endpoint", () => {
    const { client } = harness(() => json({}), { apiBaseUrl: "https://ghe.acme.dev/api/v3/" });
    expect(client.apiBaseUrl).toBe("https://ghe.acme.dev/api/v3");
    expect(client.graphqlUrl).toBe("https://ghe.acme.dev/api/graphql");
  });
});

describe("write operations", () => {
  it("submits a review with single- and multi-line inline comments", async () => {
    const { client, calls } = harness(() =>
      json({
        id: 99,
        node_id: "PRR_99",
        state: "CHANGES_REQUESTED",
        body: "Found issues",
        commit_id: "head222",
        html_url: "https://github.com/acme/app/pull/7#pullrequestreview-99",
        submitted_at: "2026-12-16T12:00:00Z",
      }),
    );
    const review = await client.submitPullRequestReview("acme", "app", 7, {
      event: "REQUEST_CHANGES",
      body: "Found issues",
      commitId: "head222",
      comments: [
        { path: "src/a.ts", line: 12, body: formatSuggestion("return x;") },
        { path: "src/b.ts", line: 20, startLine: 15, body: "range" },
        { path: "src/c.ts", line: 3, startLine: 3, side: "LEFT", body: "same line" },
      ],
    });
    expect(review).toMatchObject({ id: 99, state: "CHANGES_REQUESTED", commitId: "head222" });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe(`${API}/repos/acme/app/pulls/7/reviews`);
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
    expect(calls[0]!.body).toEqual({
      event: "REQUEST_CHANGES",
      body: "Found issues",
      commit_id: "head222",
      comments: [
        { path: "src/a.ts", line: 12, side: "RIGHT", body: "```suggestion\nreturn x;\n```" },
        { path: "src/b.ts", line: 20, side: "RIGHT", start_line: 15, start_side: "RIGHT", body: "range" },
        { path: "src/c.ts", line: 3, side: "LEFT", body: "same line" },
      ],
    });
  });

  it("rejects invalid comment ranges before calling GitHub", async () => {
    const { client, calls } = harness(() => json({}));
    await expect(
      client.submitPullRequestReview("acme", "app", 7, {
        event: "COMMENT",
        comments: [{ path: "a.ts", line: 3, startLine: 9, body: "x" }],
      }),
    ).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });

  it("creates a check run and appends annotations in batches of 50", async () => {
    let nextConclusion: string | null = null;
    const { client, calls } = harness((call) => {
      if (call.method === "POST") return json(checkRunJson(555), { status: 201 });
      return json(checkRunJson(555, { status: "completed", conclusion: nextConclusion }));
    });
    nextConclusion = "neutral";
    const annotations: CheckRunAnnotation[] = Array.from({ length: 120 }, (_, i) => ({
      path: `src/f${i}.ts`,
      startLine: i + 1,
      endLine: i + 1,
      startColumn: 1,
      endColumn: 4,
      annotationLevel: "warning",
      message: `finding ${i}`,
    }));
    const run = await client.createCheckRun("acme", "app", {
      headSha: "head222",
      status: "completed",
      conclusion: "neutral",
      detailsUrl: "https://prunae.test/reviews/1",
      output: { title: "Prunae review", summary: "3 findings", text: "x".repeat(70_000), annotations },
    });
    expect(run).toMatchObject({ id: 555, conclusion: "neutral" });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /repos/acme/app/check-runs",
      "PATCH /repos/acme/app/check-runs/555",
      "PATCH /repos/acme/app/check-runs/555",
    ]);
    type Body = { name?: string; head_sha?: string; details_url?: string; output: { text: string; annotations: Record<string, unknown>[] } };
    const bodies = calls.map((c) => c.body as Body);
    expect(bodies[0]).toMatchObject({
      name: PRUNAE_CHECK_RUN_NAME,
      head_sha: "head222",
      status: "completed",
      conclusion: "neutral",
      details_url: "https://prunae.test/reviews/1",
    });
    expect(bodies.map((b) => b.output.annotations.length)).toEqual([CHECK_RUN_ANNOTATIONS_PER_REQUEST, 50, 20]);
    expect(bodies[0]!.output.annotations[0]).toEqual({
      path: "src/f0.ts",
      start_line: 1,
      end_line: 1,
      start_column: 1,
      end_column: 4,
      annotation_level: "warning",
      message: "finding 0",
    });
    expect(bodies[2]!.output.annotations[19]).toMatchObject({ path: "src/f119.ts" });
    expect(bodies[0]!.output.text.length).toBeLessThanOrEqual(65_535);
    expect(bodies[0]!.output.text.endsWith("(truncated)")).toBe(true);
    expect(bodies[1]).not.toHaveProperty("head_sha");
  });

  it("updates a check run", async () => {
    const { client, calls } = harness(() =>
      json(checkRunJson(555, { status: "completed", conclusion: "action_required" })),
    );
    const run = await client.updateCheckRun("acme", "app", 555, {
      status: "completed",
      conclusion: "action_required",
      completedAt: "2026-12-16T12:05:00Z",
      output: {
        title: "2 blocking findings",
        summary: "See annotations",
        annotations: [
          { path: "a.ts", startLine: 3, endLine: 9, startColumn: 2, annotationLevel: "failure", message: "bug", title: "Null deref" },
        ],
      },
    });
    expect(run.conclusion).toBe("action_required");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PATCH");
    expect(calls[0]!.body).toEqual({
      status: "completed",
      conclusion: "action_required",
      completed_at: "2026-12-16T12:05:00Z",
      output: {
        title: "2 blocking findings",
        summary: "See annotations",
        annotations: [
          { path: "a.ts", start_line: 3, end_line: 9, annotation_level: "failure", message: "bug", title: "Null deref" },
        ],
      },
    });
  });

  it("creates, updates and replies to comments", async () => {
    const { client, calls } = harness((call) => {
      if (call.url.endsWith("/replies")) {
        return json(
          {
            id: 77,
            node_id: "PRRC_77",
            body: "Fixed in abc",
            path: "src/a.ts",
            in_reply_to_id: 70,
            user: { login: "prunae[bot]", type: "Bot" },
            html_url: "https://github.com/acme/app/pull/7#discussion_r77",
            created_at: "2026-12-16T12:00:00Z",
          },
          { status: 201 },
        );
      }
      return json(
        {
          id: 5,
          node_id: "IC_5",
          body: (call.body as { body: string }).body,
          user: { login: "prunae[bot]", type: "Bot" },
          html_url: "https://github.com/acme/app/pull/7#issuecomment-5",
          created_at: "2026-12-16T12:00:00Z",
          updated_at: "2026-12-16T12:00:00Z",
        },
        { status: call.method === "POST" ? 201 : 200 },
      );
    });
    expect((await client.createIssueComment("acme", "app", 7, "Summary")).body).toBe("Summary");
    expect((await client.updateIssueComment("acme", "app", 5, "Summary v2")).body).toBe("Summary v2");
    const reply = await client.replyToReviewComment("acme", "app", 7, 70, "Fixed in abc");
    expect(reply).toMatchObject({ id: 77, inReplyToId: 70, path: "src/a.ts" });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /repos/acme/app/issues/7/comments",
      "PATCH /repos/acme/app/issues/comments/5",
      "POST /repos/acme/app/pulls/7/comments/70/replies",
    ]);
    expect(calls[2]!.body).toEqual({ body: "Fixed in abc" });
  });

  it("adds reactions to issue comments, review comments and issues", async () => {
    const { client, calls } = harness((call, index) =>
      json({ id: 100 + index, content: (call.body as { content: string }).content }, { status: index === 2 ? 200 : 201 }),
    );
    expect(await client.addReaction("acme", "app", { kind: "issue_comment", id: 11 }, "eyes")).toEqual({
      id: 100,
      content: "eyes",
      created: true,
    });
    await client.addReaction("acme", "app", { kind: "review_comment", id: 22 }, "+1");
    expect((await client.addReaction("acme", "app", { kind: "issue", id: 7 }, "rocket")).created).toBe(false);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/repos/acme/app/issues/comments/11/reactions",
      "/repos/acme/app/pulls/comments/22/reactions",
      "/repos/acme/app/issues/7/reactions",
    ]);
    expect(calls[1]!.body).toEqual({ content: "+1" });
  });
});

describe("rate limits and retries", () => {
  it("honors Retry-After on 429", async () => {
    const { client, sleeps, calls } = harness((_call, index) =>
      index === 0
        ? json({ message: "Too many requests" }, { status: 429, headers: { "retry-after": "2" } })
        : json(pullRequestJson),
    );
    expect((await client.getPullRequest("acme", "app", 7)).number).toBe(7);
    expect(sleeps).toEqual([2_000]);
    expect(calls).toHaveLength(2);
  });

  it("waits until x-ratelimit-reset on a primary 403 rate limit", async () => {
    const reset = Math.floor(NOW_MS / 1000) + 30;
    const { client, sleeps } = harness((_call, index) =>
      index === 0
        ? json(
            { message: "API rate limit exceeded for installation ID 1." },
            { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
          )
        : json(pullRequestJson),
    );
    await client.getPullRequest("acme", "app", 7);
    expect(sleeps).toEqual([31_000]);
  });

  it("backs off on secondary rate limits without headers, also for writes", async () => {
    const { client, sleeps } = harness(
      (_call, index) =>
        index < 2
          ? json({ message: "You have exceeded a secondary rate limit. Please wait a few minutes." }, { status: 403 })
          : json({ id: 1, content: "eyes" }, { status: 201 }),
      { maxRetryWaitMs: 300_000 },
    );
    await client.addReaction("acme", "app", { kind: "issue", id: 7 }, "eyes");
    expect(sleeps).toEqual([60_000, 120_000]);
  });

  it("throws a typed error with retryAfterMs when retries run out", async () => {
    const { client, sleeps, calls } = harness(
      () => json({ message: "slow down" }, { status: 429, headers: { "retry-after": "1", "x-github-request-id": "REQ1" } }),
      { maxRetries: 2 },
    );
    const error = await client.getPullRequest("acme", "app", 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({
      status: 429,
      code: "secondary_rate_limited",
      retryAfterMs: 1_000,
      requestId: "REQ1",
      method: "GET",
      path: "/repos/acme/app/pulls/7",
    });
    expect((error as GitHubApiError).isRateLimit).toBe(true);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([1_000, 1_000]);
  });

  it("does not sleep past maxRetryWaitMs", async () => {
    const reset = Math.floor(NOW_MS / 1000) + 3_600;
    const { client, sleeps } = harness(() =>
      json(
        { message: "API rate limit exceeded" },
        { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } },
      ),
    );
    await expect(client.getPullRequest("acme", "app", 7)).rejects.toMatchObject({
      code: "rate_limited",
      retryAfterMs: 3_601_000,
    });
    expect(sleeps).toEqual([]);
  });

  it("does not treat a plain 403 as a rate limit", async () => {
    const { client, sleeps } = harness(() => json({ message: "Resource not accessible by integration" }, { status: 403 }));
    await expect(client.getPullRequest("acme", "app", 7)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(sleeps).toEqual([]);
  });

  it("retries 5xx and network errors only for idempotent requests", async () => {
    let failures = 0;
    const { client, sleeps } = harness((call) => {
      if (call.method === "GET" && failures < 2) {
        failures += 1;
        if (failures === 1) throw new TypeError("connection reset");
        return json({ message: "Bad gateway" }, { status: 502 });
      }
      if (call.method === "POST") return json({ message: "Bad gateway" }, { status: 502 });
      return json(pullRequestJson);
    });
    expect((await client.getPullRequest("acme", "app", 7)).number).toBe(7);
    expect(sleeps).toEqual([1_000, 2_000]);
    await expect(client.createIssueComment("acme", "app", 7, "hi")).rejects.toMatchObject({
      status: 502,
      code: "server_error",
    });
    expect(sleeps).toHaveLength(2);
  });

  it("reports network errors for writes without retrying", async () => {
    const { client, calls } = harness(() => {
      throw new TypeError("network down");
    });
    await expect(client.createIssueComment("acme", "app", 7, "hi")).rejects.toMatchObject({
      status: 0,
      code: "network_error",
    });
    expect(calls).toHaveLength(1);
  });

  it("redacts credentials from error messages", async () => {
    const { client } = harness(() =>
      json({ message: "Bad credentials for ghs_leakedtoken999 and Bearer abcdefghijkl" }, { status: 422 }),
    );
    const error = await client.getPullRequest("acme", "app", 7).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "validation_failed" });
    expect(String(error)).not.toContain("ghs_leakedtoken999");
    expect(String(error)).not.toContain("abcdefghijkl");
    expect(String(error)).not.toContain(TOKEN);
  });

  it("runs every attempt through the limiter, outside backoff sleeps", async () => {
    const events: string[] = [];
    const { client } = harness(
      (_call, index) =>
        index === 0 ? json({}, { status: 429, headers: { "retry-after": "1" } }) : json(pullRequestJson),
      {
        limiter: async (task) => {
          events.push("acquire");
          try {
            return await task();
          } finally {
            events.push("release");
          }
        },
        sleep: async () => {
          events.push("sleep");
        },
      },
    );
    await client.getPullRequest("acme", "app", 7);
    expect(events).toEqual(["acquire", "release", "sleep", "acquire", "release"]);
  });
});

// -----------------------------------------------------------------------------------------------------------------
// GitHubAppAuth integration
// -----------------------------------------------------------------------------------------------------------------

let pkcs8Pem: string;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  let binary = "";
  for (const byte of der) binary += String.fromCharCode(byte);
  pkcs8Pem = `-----BEGIN PRIVATE KEY-----\n${(btoa(binary).match(/.{1,64}/g) ?? []).join("\n")}\n-----END PRIVATE KEY-----\n`;
});

describe("installation auth", () => {
  function appHarness(apiHandler: (token: string, index: number) => Response) {
    let issued = 0;
    const apiTokens: string[] = [];
    const fetchMock = vi.fn<FetchLike>(async (input, init) => {
      const authorization = headersOf(init).authorization ?? "";
      if (input.endsWith("/app/installations/42/access_tokens")) {
        issued += 1;
        return json(
          { token: `ghs_install_${issued}`, expires_at: new Date(NOW_MS + 3_600_000).toISOString() },
          { status: 201 },
        );
      }
      const token = authorization.replace(/^Bearer /, "");
      apiTokens.push(token);
      return apiHandler(token, apiTokens.length - 1);
    });
    const app = new GitHubAppAuth({ appId: "12345", privateKey: pkcs8Pem, fetch: fetchMock, now: () => NOW_MS });
    const client = createInstallationClient(app, 42, { fetch: fetchMock, sleep: async () => {}, now: () => NOW_MS });
    return { client, apiTokens, tokensIssued: () => issued };
  }

  it("invalidates the installation token after a 401 and retries once", async () => {
    const { client, apiTokens, tokensIssued } = appHarness((token) =>
      token === "ghs_install_1" ? json({ message: "Bad credentials" }, { status: 401 }) : json(pullRequestJson),
    );
    expect((await client.getPullRequest("acme", "app", 7)).number).toBe(7);
    expect(apiTokens).toEqual(["ghs_install_1", "ghs_install_2"]);
    expect(tokensIssued()).toBe(2);
    // The refreshed token stays cached for the next request.
    await client.getPullRequest("acme", "app", 7);
    expect(tokensIssued()).toBe(2);
  });

  it("throws unauthorized when the fresh token is also rejected", async () => {
    const { client, apiTokens } = appHarness(() => json({ message: "Bad credentials" }, { status: 401 }));
    const error = await client.getPullRequest("acme", "app", 7).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 401, code: "unauthorized" });
    expect(apiTokens).toHaveLength(2);
    expect(String(error)).not.toContain("ghs_install");
  });
});

describe("GitHub authorization", () => {
  it("dismisses only its own requests for changes, and only at the reviewed head", async () => {
    const pr = { state: "OPEN", headRefOid: "head" };
    // Two pages: an older request past the first page must not stay in force.
    const pages: Record<string, unknown> = {
      first: { pageInfo: { hasNextPage: true, endCursor: "next" }, nodes: [{ databaseId: 5, viewerDidAuthor: true }, { databaseId: 6, viewerDidAuthor: false }] },
      next: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ databaseId: 7, viewerDidAuthor: true }] },
    };
    const { client, calls } = harness((call) => json(call.method === "PUT" ? {}
      : { data: { repository: { pullRequest: { ...pr, reviews: pages[(call.body as any).variables.after ?? "first"] } } } }));
    const sent = () => calls.filter((c) => c.method === "PUT").map((c) => ({ path: new URL(c.url).pathname, body: c.body }));
    expect(await client.withdrawChangeRequests("org", "app", 1, "older", "why")).toBe(0);
    pr.state = "MERGED";
    expect(await client.withdrawChangeRequests("org", "app", 1, "head", "why")).toBe(0);
    expect(sent()).toEqual([]);
    pr.state = "OPEN";
    expect(await client.withdrawChangeRequests("org", "app", 1, "head", "why")).toBe(2);
    expect(sent()).toEqual([5, 7].map((id) => ({ path: `/repos/org/app/pulls/1/reviews/${id}/dismissals`, body: { message: "why", event: "DISMISS" } })));
  });

  it("requires write access for branch jobs", async () => {
    for (const permission of ["read", "triage", "write", "admin", "unknown"]) {
      const { client } = harness(() => json({ permission }));
      expect(await client.canWrite("org", "app", "bob")).toBe(["write", "admin"].includes(permission));
    }
  });

  it("requires the same revision, complete review data and passing required checks", async () => {
    const pageInfo = { hasNextPage: false };
    const nodes = [{ databaseId: 11, isRequired: true, status: "IN_PROGRESS", conclusion: "" }];
    const pr = {
      state: "OPEN", isDraft: false, headRefOid: "head", baseRefOid: "base",
      latestOpinionatedReviews: { pageInfo, nodes: [] as { state: string; viewerDidAuthor?: boolean }[] },
      commits: { nodes: [{ commit: { oid: "head", statusCheckRollup: { contexts: { nodes, pageInfo } } } }] },
    };
    const { client } = harness(() => json({ data: { repository: { pullRequest: pr } } }));
    const check = () => client.approvalState("org", "app", 1, "base", "head", 11);
    expect(await check()).toBe("ready");
    expect(await client.approvalState("org", "app", 1, "base", "head")).toBe("pending");
    Object.assign(nodes[0]!, { status: "COMPLETED", conclusion: "FAILURE" });
    expect(await check()).toBe("blocked");
    Object.assign(nodes[0]!, { status: "COMPLETED", conclusion: "SUCCESS" });
    expect(await client.approvalState("org", "app", 1, "base", "head")).toBe("ready");
    // As on GitHub, a required job its own condition skipped does not stand in the way.
    for (const [conclusion, state] of [["SKIPPED", "ready"], ["NEUTRAL", "ready"], ["CANCELLED", "blocked"], ["TIMED_OUT", "blocked"]] as const) {
      nodes[0]!.conclusion = conclusion;
      expect(await check(), conclusion).toBe(state);
    }
    nodes[0]!.conclusion = "SUCCESS";
    nodes.push({ databaseId: 12, isRequired: true, status: "IN_PROGRESS", conclusion: "" });
    expect(await check()).toBe("pending");
    Object.assign(nodes[1]!, { status: "COMPLETED", conclusion: "SUCCESS" });
    expect(await check()).toBe("ready");
    pr.latestOpinionatedReviews.nodes.push({ state: "CHANGES_REQUESTED" });
    expect(await check()).toBe("blocked");
    // Prunae's own request for changes never stands in the way of the approval that replaces it.
    pr.latestOpinionatedReviews.nodes[0]!.viewerDidAuthor = true;
    Object.assign(pr, { reviewDecision: "CHANGES_REQUESTED" });
    expect(await check()).toBe("ready");
    pr.latestOpinionatedReviews.nodes.pop();
    pr.headRefOid = "moved";
    expect(await check()).toBe("blocked");
    pr.headRefOid = "head";
    pageInfo.hasNextPage = true;
    expect(await check()).toBe("blocked");
  });
});
