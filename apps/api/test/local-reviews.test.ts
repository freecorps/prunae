// Private reviews of local changes, end to end in workerd: tokens, limits, the review itself and what it leaves behind.
import { SELF, env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { setReviewRuntime } from "../src/review/runtime.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const BASE_SHA = "d".repeat(40);
const PATH = "src/invoice.ts";
const BASE_TEXT = ["export function total(items: number[]) {", "  if (items.length === 0) return 0;", "  return items.reduce((a, b) => a + b);", "}", ""].join("\n");
const GUARD = "  if (items.length === 0) return 0;";
const REDUCE = "  return items.reduce((a, b) => a + b);";
const MARK = "localOnlyMarker";
const DIFF = [`diff --git a/${PATH} b/${PATH}`, `--- a/${PATH}`, `+++ b/${PATH}`, "@@ -1,4 +1,4 @@", " export function total(items: number[]) {", `-${GUARD}`, `+  const ${MARK} = items;`,
  ` ${REDUCE}`, " }", ""].join("\n");
let seq = 0;

async function post(path: string, body: unknown): Promise<any> {
  const result: any = await (await SELF.fetch(BASE + path, { method: "POST", headers: ADMIN, body: JSON.stringify(body) })).json();
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}
const hex = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), b => b.toString(16).padStart(2, "0")).join("");

function answer(name: string, args: unknown): Response {
  const chunks = [{ id: "c", model: "m", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "t", type: "function", function: { name, arguments: JSON.stringify(args) } }] } }] },
    { id: "c", model: "m", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }];
  return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

interface Options { enabled?: boolean; endpoint?: boolean; clean?: boolean; down?: boolean; verdict?: "confirmed" | "undetermined"; base?: string | null; runtime?: Record<string, unknown>; onCall?: () => Promise<void>; members?: string[] }

async function setup(options: Options = {}) {
  const org = `local-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  const fullName = `${org}/app`;
  const [githubRepoId, installation] = [970_000 + seq, 960_000 + seq];
  const insert = async (at: string, table: string, doc: Record<string, unknown>): Promise<string> => {
    const value = await post("/api/_ember/data/insert", { shard: at, table, doc });
    return typeof value === "string" ? value : value.id ?? value._id;
  };
  const call = (fn: string, args: unknown = {}, subject = "ana") => post("/api/_ember/run", { fn, args, shard, as: { subject, claims: { org } } });
  const raw = async (fn: string, args: unknown, subject = "ana"): Promise<any> =>
    (await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: ADMIN, body: JSON.stringify({ fn, args, shard, as: { subject, claims: { org } } }) })).json();
  let auth = 0;
  /** What the Auth object does when a membership changes: the only writer of a shard's `auth:*` tables. */
  const replicate = async (rows: { op: string; table: string; id: string; doc?: unknown }[]) => {
    const prev = auth;
    const stub: any = env.SHARD.get(env.SHARD.idFromName(shard));
    const out = await stub.mutation(shard, "_ember:replicaApply", { source: "auth", prev, rows: rows.map(r => ({ ...r, seq: ++auth })) }, null, true);
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true, value: { applied: rows.length } });
  };
  await replicate((options.members ?? ["ana", "bia"]).flatMap(id => [
    { op: "upsert", table: "auth:user", id, doc: { id, name: id, email: `${id}@example.com` } },
    { op: "upsert", table: "auth:member", id: `m-${id}`, doc: { id: `m-${id}`, organizationId: org, userId: id, role: "member" } },
  ]));
  await insert("global:main", "installations", { githubInstallationId: installation, accountLogin: org, accountType: "Organization", orgShardKey: org, suspended: false, updatedAt: 1 });
  await insert("global:main", "repoDirectory", { fullName, githubRepoId, githubInstallationId: installation, orgShardKey: org, updatedAt: 1 });
  const endpointId = options.endpoint === false ? undefined : await insert(shard, "llmEndpoints", {
    name: "llm", provider: "opendesign", baseUrl: "https://llm.test/v1", secretRef: "", maxConcurrency: 4, headroomSlots: 0, costScale: 1, enabled: true, updatedAt: 1 });
  await insert(shard, "repositories", { githubRepoId, owner: org, name: "app", fullName, defaultBranch: "main", enabled: true, autoReview: true,
    timeBudgetSeconds: 300, reviewModel: "test-model", updatedAt: 1, ...(endpointId ? { endpointId } : {}) });
  if (options.enabled !== false) await call("profiles:setOrgDefaults", { values: { "local.enabled": true } });

  const seen = { github: [] as string[], prompts: [] as string[] };
  const base = options.base === undefined ? BASE_TEXT : options.base;
  const reader: Record<string, unknown> = {
    getFileContent: async (_o: string, _r: string, path: string) => path === PATH && base !== null
      ? { kind: "text", path, sha: "s", size: base.length, text: base } : { kind: "missing", path },
    getRepoTree: async () => {
      if (base === null) throw new Error("no such commit");
      return { sha: BASE_SHA, truncated: false, entries: [{ path: PATH, type: "blob", sha: "s", size: base.length }] };
    },
  };
  setReviewRuntime({
    generation: { concernPasses: ["logic"], lookupRounds: 1, intentPass: false, fixRegressionPass: false },
    sleep: async () => undefined,
    ...options.runtime,
    // Any other GitHub call (a review, a comment, a check run) is recorded and fails.
    github: () => new Proxy(reader, { get: (target, name) => { if (typeof name === "string" && name !== "then") seen.github.push(String(name)); return Reflect.get(target, name); } }) as any,
    llmFetch: async (_url, init) => {
      const prompt = String(init.body);
      seen.prompts.push(prompt);
      await options.onCall?.();
      if (options.down) return new Response(JSON.stringify({ error: { message: "no balance" } }), { status: 402 });
      if (prompt.includes("submit_verdict")) {
        return answer("submit_verdict", { verdict: options.verdict ?? "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: [`${PATH}:2`], reason: "The guard is gone." });
      }
      return answer("submit_review", { summary: "ok", findings: options.clean ? [] : [{ path: PATH, line: 2, severity: "high", category: "correctness", confidence: 0.9,
        title: "Empty lists throw", body: "reduce without an initial value throws on an empty array.", evidence: `const ${MARK} = items;` }] });
    },
  });

  const token = async (subject = "ana") => {
    const value = `prl_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "")}`;
    const { id } = await call("localReviews:createToken", { name: "laptop", hash: await hex(value), hint: value.slice(-4) }, subject);
    return { value, id: id as string };
  };
  const request = async (method: string, path: string, bearer: string, body?: unknown) => {
    const res = await SELF.fetch(`${BASE}/local-reviews/${path}`, { method, headers: { authorization: `Token ${bearer}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const submit = (bearer: string, diff = DIFF, repo = fullName) => request("POST", repo, bearer, { baseSha: BASE_SHA, diff });
  const settled = async (bearer: string, id: string) => {
    for (let i = 0; i < 400; i++) {
      const res = await request("GET", `${fullName}/${id}`, bearer);
      if (!["receiving", "queued", "running"].includes(res.body.status)) return res;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("the review never settled");
  };
  const rows = async (table: string): Promise<any[]> => {
    const res: any = await (await SELF.fetch(`${BASE}/api/_ember/data/list?shard=${encodeURIComponent(shard)}&table=${table}&limit=200`, { headers: ADMIN })).json();
    return res.value.page ?? res.value.rows ?? res.value;
  };
  const stored = async (id: string) => (await env.EMBER_FILES.list({ prefix: `local/${org}/${id}/` })).objects.map(o => o.key.split("/").pop()).sort();
  const gone = async (id: string) => {
    for (let i = 0; i < 200 && (await stored(id)).length > 0; i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect(await stored(id)).toEqual([]);
  };
  return { org, shard, fullName, call, raw, token, request, submit, settled, rows, stored, gone, seen, insert, replicate };
}

/** A gate the model call waits at, to act while a review runs. */
function gate() {
  // Polled: workerd does not wake a request with a promise another request resolved.
  const state = { reached: false, open: false };
  const until = async (key: keyof typeof state) => { while (!state[key]) await new Promise(resolve => setTimeout(resolve, 10)); };
  return { started: () => until("reached"), open: () => { state.open = true; }, onCall: async () => { state.reached = true; await until("open"); } };
}

afterEach(() => setReviewRuntime(null));

describe("a review of local changes", () => {
  it("answers with verified findings and leaves nothing in the pull request history", async () => {
    const t = await setup();
    const { value } = await t.token();
    const created = await t.submit(value);
    expect(created.status, JSON.stringify(created.body)).toBe(202);
    expect(created.headers.get("cache-control")).toContain("no-store");
    const { status, body } = await t.settled(value, created.body.id);
    expect(status).toBe(200);
    expect(body).toMatchObject({ status: "completed", coverage: "complete", result: { baseSha: BASE_SHA, filesChanged: 1, filesReviewed: 1, limitations: [],
      findings: [{ path: PATH, line: 2, severity: "high", title: "Empty lists throw" }] } });
    expect(t.seen.prompts[0]).toContain("local changes before a push");

    for (const table of ["reviews", "findings", "reviewParts", "regressionMemories", "rejectedFindings", "learnedRules"]) expect(await t.rows(table), table).toEqual([]);
    expect(new Set(t.seen.github)).toEqual(new Set(["getFileContent", "getRepoTree"]));
    const ledger = await t.rows("usageLedger");
    expect(ledger.length).toBeGreaterThan(1);
    for (const row of ledger) {
      expect(row.stage).toBe("local_review");
      expect(row.reviewId).toBeUndefined();
    }
    const [row] = await t.rows("localReviews");
    expect(JSON.stringify(row)).not.toContain(PATH);
    // The text rebuilt from the diff is only where the diff and the result are.
    for (const { key } of (await env.EMBER_FILES.list()).objects) {
      if (key.startsWith(`local/${t.org}/`)) continue;
      expect(await (await env.EMBER_FILES.get(key))!.text(), key).not.toContain(MARK);
    }
    await t.call("localReviews:purge", { id: created.body.id });
    expect(await t.stored(created.body.id)).toEqual([]);
  });

  it("says a clean review is clean", async () => {
    const t = await setup({ clean: true });
    const { value } = await t.token();
    const { body } = await t.settled(value, (await t.submit(value)).body.id);
    expect(body).toMatchObject({ coverage: "complete", result: { findings: [], needsHumanLook: [], notReviewed: [] } });
  });

  it("is complete for a file with a byte order mark, which GitHub's text comes without, and for a symlink", async () => {
    const typechange = [`diff --git a/${PATH} b/${PATH}`, "deleted file mode 100644", `--- a/${PATH}`, "+++ /dev/null", "@@ -1,4 +0,0 @@",
      ...BASE_TEXT.trimEnd().split("\n").map(line => `-${line}`), `diff --git a/${PATH} b/${PATH}`, "new file mode 120000", "--- /dev/null", `+++ b/${PATH}`,
      "@@ -0,0 +1 @@", "+other.ts", "\\ No newline at end of file", ""].join("\n");
    for (const diff of [DIFF.replace(" export function", " \uFEFFexport function"), typechange]) {
      const t = await setup({ clean: true });
      const { value } = await t.token();
      const { body } = await t.settled(value, (await t.submit(value, diff)).body.id);
      expect(body).toMatchObject({ coverage: "complete", result: { filesChanged: 1, filesReviewed: 1, limitations: [] } });
    }
  });

  it("is complete when the base is a symlink, for which GitHub answers with its target's text", async () => {
    const relinked = [`diff --git a/${PATH} b/${PATH}`, "index 1111111..2222222 120000", `--- a/${PATH}`, `+++ b/${PATH}`, "@@ -1 +1 @@",
      "-other.ts", "\\ No newline at end of file", "+another.ts", "\\ No newline at end of file", ""].join("\n");
    const unlinked = [`diff --git a/${PATH} b/${PATH}`, "deleted file mode 120000", `--- a/${PATH}`, "+++ /dev/null", "@@ -1 +0,0 @@", "-other.ts",
      "\\ No newline at end of file", `diff --git a/${PATH} b/${PATH}`, "new file mode 100644", "--- /dev/null", `+++ b/${PATH}`, "@@ -0,0 +1 @@", "+export {};", ""].join("\n");
    for (const diff of [relinked, unlinked]) {
      const t = await setup({ clean: true });
      const { value } = await t.token();
      const { body } = await t.settled(value, (await t.submit(value, diff)).body.id);
      expect(body).toMatchObject({ coverage: "complete", result: { filesChanged: 1, filesReviewed: 1, limitations: [] } });
    }
  });

  it("is partial, never clean, without the base commit, on another base, or with an unproven claim", async () => {
    for (const options of [{ base: null, clean: true }, { base: "something else\n", clean: true }, { verdict: "undetermined" as const }, { runtime: { maxVerifiedDrafts: 0 } }]) {
      const t = await setup(options);
      const { value } = await t.token();
      const { body } = await t.settled(value, (await t.submit(value)).body.id);
      expect(body, JSON.stringify({ options, body })).toMatchObject({ status: "completed", coverage: "partial" });
      expect(body.result.limitations.length + body.result.needsHumanLook.length).toBeGreaterThan(0);
    }
  });

  it("fails, and deletes the diff, when the model does not answer", async () => {
    const t = await setup({ down: true });
    const { value } = await t.token();
    const id = (await t.submit(value)).body.id;
    const { body } = await t.settled(value, id);
    expect(body).toMatchObject({ status: "failed", error: "model_unavailable" });
    expect(body.result).toBeUndefined();
    await t.gone(id);
  });
});

describe("who may ask", () => {
  it("gives one answer to every bad token and unknown repository, and creates no shard", async () => {
    const [t, other] = [await setup(), await setup()];
    const [mine, theirs] = [await t.token(), await other.token()];
    const refused = await t.submit("nope");
    expect(refused.status).toBe(401);
    for (const [bearer, repo] of [[theirs.value, t.fullName], [mine.value, other.fullName], [mine.value, "nobody/app"], [mine.value, `${t.org}/other`]] as const) {
      const res = await t.submit(bearer, DIFF, repo);
      expect([res.status, res.body]).toEqual([401, refused.body]);
    }
  });

  it("refuses expired tokens, revoked tokens and people who left the organization", async () => {
    const t = await setup({ clean: true });
    const expired = `prl_${"a".repeat(43)}`;
    await t.insert(t.shard, "localTokens", { hash: await hex(expired), userId: "ana", name: "old", hint: "aaaa", createdAt: 1, expiresAt: 2 });
    expect((await t.submit(expired)).status).toBe(401);
    const [ana, bia] = [await t.token("ana"), await t.token("bia")];
    await t.call("localReviews:revokeToken", { tokenId: ana.id });
    expect((await t.submit(ana.value)).status).toBe(401);
    await t.replicate([{ op: "delete", table: "auth:member", id: "m-bia" }]);
    expect((await t.submit(bia.value)).status).toBe(401);
  });

  it("keeps a review and a token to the person who made them", async () => {
    const t = await setup({ clean: true });
    const [ana, bia] = [await t.token("ana"), await t.token("bia")];
    const { id } = (await t.submit(ana.value)).body;
    await t.settled(ana.value, id);
    expect((await t.request("GET", `${t.fullName}/${id}`, bia.value)).status).toBe(404);
    expect((await t.request("DELETE", `${t.fullName}/${id}`, bia.value)).status).toBe(404);
    expect(await t.raw("localReviews:revokeToken", { tokenId: ana.id }, "bia")).toMatchObject({ ok: false });
    const listed = await t.call("localReviews:listTokens", {}, "bia");
    expect(listed.map((row: any) => row.id)).toEqual([bia.id]);
    expect(JSON.stringify(listed)).not.toContain(await hex(bia.value));
    expect(await t.raw("localReviews:createToken", { name: "x", hash: "a".repeat(64), hint: "aaaa" }, "stranger")).toMatchObject({ ok: false });
  });

  it("is off until an owner turns it on, and needs a model", async () => {
    const off = await setup({ enabled: false });
    expect(await off.submit((await off.token()).value)).toMatchObject({ status: 403, body: { error: "disabled" } });
    const bare = await setup({ endpoint: false });
    expect(await bare.submit((await bare.token()).value)).toMatchObject({ status: 409, body: { error: "no_model" } });
  });
});

describe("what may be sent", () => {
  it("refuses bad bodies, paths, sizes and secrets before anything is stored", async () => {
    const t = await setup();
    const { value } = await t.token();
    const send = (body: unknown) => t.request("POST", t.fullName, value, body);
    expect(await send("not json")).toMatchObject({ status: 400 });
    expect(await send({ baseSha: "main", diff: DIFF })).toMatchObject({ status: 400 });
    expect(await t.submit(value, "")).toMatchObject({ status: 422, body: { error: "empty_diff" } });
    expect(await t.submit(value, DIFF.replaceAll(PATH, "../../etc/passwd"))).toMatchObject({ status: 422, body: { error: "invalid_path" } });
    expect(await t.submit(value, DIFF + `+${"x".repeat(600 * 1024)}`)).toMatchObject({ status: 413 });
    expect(await t.submit(value, "x".repeat(2 * 1024 * 1024))).toMatchObject({ status: 413 });
    const secret = `ghp_${"A1b2C3d4E5".repeat(4).slice(0, 36)}`;
    const leaked = await t.submit(value, DIFF.replace(`const ${MARK} = items;`, `const token = "${secret}";`));
    expect(leaked).toMatchObject({ status: 422, body: { error: "secrets_detected" } });
    expect(JSON.stringify(leaked.body)).not.toContain(secret);
    expect(await t.rows("localReviews")).toEqual([]);
  });
});

describe("limits and endings", () => {
  it("does not repeat a review under way, and holds each person to two at once", async () => {
    const g = gate();
    const t = await setup({ clean: true, onCall: g.onCall });
    const { value } = await t.token();
    const first = await t.submit(value);
    await g.started();
    expect((await t.submit(value)).body.id).toBe(first.body.id);
    const second = await t.submit(value, DIFF.replace(MARK, "other"));
    expect(second.status).toBe(202);
    const third = await t.submit(value, DIFF.replace(MARK, "third"));
    expect(third).toMatchObject({ status: 429, body: { error: "too_many_active" } });
    expect(Number(third.headers.get("retry-after"))).toBeGreaterThan(0);
    g.open();
    await Promise.all([t.settled(value, first.body.id), t.settled(value, second.body.id)]);
  });

  it("takes over a request that never finished storing its diff, and queues it once", async () => {
    const t = await setup({ clean: true });
    const { value, id: tokenId } = await t.token();
    const [repo] = await t.rows("repositories");
    const id = await t.insert(t.shard, "localReviews", { repoId: repo._id, tokenId, userId: "ana", baseSha: BASE_SHA, diffHash: await hex(DIFF), status: "receiving", createdAt: Date.now(), expiresAt: Date.now() + 1e6 });
    const answers = await Promise.all([t.submit(value), t.submit(value)]);
    expect(answers.map(a => [a.status, a.body.id])).toEqual([[202, id], [202, id]]);
    expect((await t.settled(value, id)).body).toMatchObject({ status: "completed" });
    expect(await t.rows("localReviews")).toHaveLength(1);
    expect(t.seen.prompts).toHaveLength(1);
  });

  it("holds each person to 20 an hour", async () => {
    const t = await setup({ clean: true });
    const { value, id: tokenId } = await t.token();
    const [repo] = await t.rows("repositories");
    for (let i = 0; i < 20; i++) {
      await t.insert(t.shard, "localReviews", { repoId: repo._id, tokenId, userId: "ana", baseSha: BASE_SHA, diffHash: `${i}`, status: "completed", createdAt: Date.now() - i * 1000, expiresAt: Date.now() + 1e6 });
    }
    expect(await t.submit(value)).toMatchObject({ status: 429, body: { error: "hourly_limit" } });
  });

  it("stops calling the model and keeps nothing once canceled, or once its token is revoked", async () => {
    for (const how of ["cancel", "revoke"] as const) {
      const g = gate();
      const t = await setup({ onCall: g.onCall });
      const { value, id: tokenId } = await t.token();
      const watcher = await t.token();
      const { id } = (await t.submit(value)).body;
      await g.started();
      if (how === "cancel") expect(await t.request("DELETE", `${t.fullName}/${id}`, value)).toMatchObject({ status: 200, body: { status: "canceled" } });
      else await t.call("localReviews:revokeToken", { tokenId });
      const calls = t.seen.prompts.length;
      g.open();
      for (let i = 0; i < 200 && (await t.rows("localReviews"))[0].estimatedUsd === undefined; i++) await new Promise(resolve => setTimeout(resolve, 25));
      expect((await t.request("GET", `${t.fullName}/${id}`, watcher.value)).body).toMatchObject({ status: "canceled" });
      expect(t.seen.prompts).toHaveLength(calls);
      await t.gone(id);
    }
  });

  it("gives up on a review that never ends, and stops serving an expired one", async () => {
    const t = await setup();
    const { value, id: tokenId } = await t.token();
    const [repo] = await t.rows("repositories");
    const row = { repoId: repo._id, tokenId, userId: "ana", baseSha: BASE_SHA, diffHash: "h", createdAt: Date.now() - 1000 };
    const stuck = await t.insert(t.shard, "localReviews", { ...row, status: "running", expiresAt: Date.now() + 1e6 });
    await env.EMBER_FILES.put(`local/${t.org}/${stuck}/diff.patch`, DIFF);
    await t.call("localReviews:giveUp", { id: stuck });
    expect((await t.request("GET", `${t.fullName}/${stuck}`, value)).body).toMatchObject({ status: "failed", error: "timed_out" });
    await t.gone(stuck);
    const old = await t.insert(t.shard, "localReviews", { ...row, status: "completed", expiresAt: Date.now() - 1 });
    await env.EMBER_FILES.put(`local/${t.org}/${old}/result.json`, "{}");
    expect((await t.request("GET", `${t.fullName}/${old}`, value)).status).toBe(410);
  });
});
