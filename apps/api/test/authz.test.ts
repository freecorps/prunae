// Tenant isolation, end to end in workerd: org-scoped RPCs route by the caller's `org` claim
// (`shard: { org: fromAuth("org") }`), and the signed-in HTTP routes (/mcp, /traces) only ever reach `org:<claim>`.
import { SELF, env, listDurableObjectIds } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { admitShard } from "../src/auth/admitShard.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const JSON_ONLY = { "content-type": "application/json" };
const ALPHA = "org:alpha";
const BETA = "org:beta";

/** Test tokens: `user:<sub>|<email>|<name>|<org>` (no org segment: a signed-in user with no active organization). */
function member(org: string | null): Record<string, string> {
  const token = `user:ana|ana@example.com|Ana${org === null ? "" : `|${org}`}`;
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}
const ALPHA_MEMBER = member("alpha");
const NO_ORG = member(null);

async function rpc(kind: "query" | "mutation" | "action", fn: string, args: unknown, headers: Record<string, string>, shard?: string) {
  const res = await SELF.fetch(`${BASE}/api/${kind}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ fn, args, ...(shard !== undefined ? { shard } : {}) }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function insert(shard: string, table: string, doc: Record<string, unknown>): Promise<string> {
  const res = await SELF.fetch(`${BASE}/api/_ember/data/insert`, { method: "POST", headers: ADMIN, body: JSON.stringify({ shard, table, doc }) });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return typeof body.value === "string" ? body.value : (body.value.id ?? body.value._id);
}

async function rows(shard: string, table: string): Promise<any[]> {
  const res = await SELF.fetch(`${BASE}/api/_ember/data/list?shard=${encodeURIComponent(shard)}&table=${table}&limit=200`, { headers: ADMIN });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value.page ?? body.value.rows ?? body.value;
}

async function mcp(query: string, headers: Record<string, string>, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "prunae_list_reviews", arguments: {} } }) {
  const res = await SELF.fetch(`${BASE}/mcp${query}`, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null };
}

async function trace(path: string, headers: Record<string, string> = {}) {
  const res = await SELF.fetch(`${BASE}/traces/${path}`, { headers });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

/** A tenant with one repository and one completed review whose trace is in R2. */
async function seedTenant(shard: string, githubRepoId: number) {
  const key = shard.slice("org:".length);
  const repoId = await insert(shard, "repositories", {
    githubRepoId,
    owner: key,
    name: "svc",
    fullName: `${key}/svc`,
    defaultBranch: "main",
    enabled: true,
    autoReview: true,
    timeBudgetSeconds: 300,
    updatedAt: Date.now(),
  });
  const r2TraceKey = `traces/${key}/authz-review.json`;
  await env.EMBER_FILES.put(r2TraceKey, JSON.stringify({ tenant: key }));
  const reviewId = await insert(shard, "reviews", {
    repoId,
    prNumber: 1,
    prTitle: `${key} change`,
    prAuthor: "dev",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    trigger: "manual",
    status: "completed",
    verdict: "approve",
    filesChanged: 1,
    filesReviewed: 1,
    filesSkipped: 0,
    findingsPosted: 0,
    totalInputTokens: 0,
    totalCachedTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    startedAt: Date.now(),
    r2TraceKey,
  });
  return { repoId, reviewId };
}

const upsertArgs = (githubRepoId: number, owner: string) => ({
  githubRepoId,
  owner,
  name: "intruder",
  defaultBranch: "main",
  enabled: true,
  autoReview: true,
});

/** Valid `quality:archiveFixture` args (an action): any refusal below is the shard check, not validation. */
const FIXTURE = {
  repoFullName: "acme/svc",
  prNumber: 1,
  headSha: "c".repeat(40),
  diff: "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-a\n+b\n",
  groundTruth: [],
};

let alpha: { repoId: string; reviewId: string };
let beta: { repoId: string; reviewId: string };

beforeAll(async () => {
  alpha = await seedTenant(ALPHA, 91_001);
  beta = await seedTenant(BETA, 92_001);
});

describe("org-scoped RPCs route by the caller's org claim", () => {
  it("rejects unauthenticated callers on queries, mutations and actions", async () => {
    // A bad token is a 401 at the edge, before any shard is touched.
    const forged = await rpc("query", "repos:list", {}, { authorization: "Bearer forged", ...JSON_ONLY }, ALPHA);
    expect(forged.status).toBe(401);
    expect(forged.body.error.code).toBe("unauthenticated");

    // No token at all: a named shard is refused in the Worker, before it is reached (`admitShard`). Without a name there
    // is no shard to go to: Ember's `Unauthenticated` engine error, a 400. Only a token that fails verification is a 401.
    for (const [kind, fn, args] of [
      ["query", "repos:list", {}],
      ["query", "reviews:listRecent", {}],
      ["mutation", "repos:upsert", upsertArgs(91_999, "alpha")],
      ["mutation", "endpoints:create", { name: "x", provider: "openai", secretRef: "" }],
      ["action", "quality:archiveFixture", FIXTURE],
    ] as const) {
      for (const shard of [ALPHA, undefined]) {
        const res = await rpc(kind, fn, args, JSON_ONLY, shard);
        expect(res.status, `${fn} @ ${shard}`).toBe(shard ? 403 : 400);
        expect(res.body.ok, `${fn} @ ${shard}`).toBe(false);
        expect(res.body.error.code, `${fn} @ ${shard}`).toBe(shard ? "shard_refused" : "Unauthenticated");
      }
    }
    expect((await rows(ALPHA, "repositories")).filter((r) => r.githubRepoId === 91_999)).toEqual([]);
  });

  it("persists a tenant's review budget independently of the auto-review toggle", async () => {
    const patch = (data: Record<string, unknown>, shard = ALPHA) =>
      rpc("mutation", "repos:updateReviewSettings", { updates: [{ repoId: alpha.repoId, ...data }] }, ALPHA_MEMBER, shard);
    expect((await patch({ repoId: beta.repoId, timeBudgetSeconds: 600 }, BETA)).body.error.code).toBe("shard_refused");
    // Even when the shard is inferred from the signed-in member, a foreign ID cannot route a write.
    const foreign = await rpc("mutation", "repos:updateReviewSettings", { updates: [{ repoId: beta.repoId, timeBudgetSeconds: 600 }] }, ALPHA_MEMBER);
    expect(foreign.body.ok).toBe(false);
    expect((await rows(BETA, "repositories")).find(r => r._id === beta.repoId)).toMatchObject({ timeBudgetSeconds: 300 });
    expect((await patch({ timeBudgetSeconds: 600 })).body.ok).toBe(true);
    expect((await patch({ autoReview: false })).body.ok).toBe(true);
    for (const timeBudgetSeconds of [0, 1.5, 901]) expect((await patch({ timeBudgetSeconds })).body.ok).toBe(false);
    const repo = (await rpc("query", "repos:list", {}, ALPHA_MEMBER)).body.value.find((r: any) => r._id === alpha.repoId);
    expect(repo).toMatchObject({ timeBudgetSeconds: 600, autoReview: false, enabled: true });
    await patch({ timeBudgetSeconds: 300, autoReview: true });
  });

  it("applies onboarding selections together or leaves every repository unchanged", async () => {
    const headers = member("onboarding");
    const create = async (id: number, enabled = true) =>
      (await rpc("mutation", "repos:upsert", { ...upsertArgs(id, "onboarding"), name: `repo-${id}`, enabled }, headers)).body.value;
    const first = await create(101);
    const second = await create(102);
    const removed = await create(103, false);
    const save = (ids: string[]) => rpc("mutation", "repos:updateReviewSettings", {
      updates: ids.map(repoId => ({ repoId, autoReview: false })),
    }, headers);
    const enabledIds = async () => (await rows("org:onboarding", "repositories"))
      .filter(r => r.enabled && r.autoReview).map(r => r._id).sort();

    expect((await save([first, second, removed])).body.ok).toBe(false);
    expect(await enabledIds()).toEqual([first, second].sort());
    expect((await save([first, second])).body.ok).toBe(true);
    expect(await enabledIds()).toEqual([]);
  });

  it("rejects a signed-in user without an active organization", async () => {
    for (const [kind, fn, args] of [
      ["query", "repos:list", {}],
      ["mutation", "repos:upsert", upsertArgs(91_998, "alpha")],
      ["action", "quality:archiveFixture", FIXTURE],
    ] as const) {
      for (const shard of [ALPHA, undefined]) {
        const res = await rpc(kind, fn, args, NO_ORG, shard);
        expect(res.status, `${fn} @ ${shard}`).toBe(shard ? 403 : 400);
        expect(res.body.error.code, `${fn} @ ${shard}`).toBe(shard ? "shard_refused" : "WrongShard");
      }
    }
    expect((await rows(ALPHA, "repositories")).filter((r) => r.githubRepoId === 91_998)).toEqual([]);
  });

  it("lets an org:alpha member read and write org:alpha, and refuses every read or write of org:beta", async () => {
    // Own tenant: named or implied by the claim.
    const named = await rpc("query", "repos:list", {}, ALPHA_MEMBER, ALPHA);
    expect(named.status).toBe(200);
    expect(named.body.value.map((r: any) => r.fullName)).toEqual(["alpha/svc"]);
    const implied = await rpc("query", "repos:list", {}, ALPHA_MEMBER);
    expect(implied.status).toBe(200);
    expect(implied.body.value.map((r: any) => r.fullName)).toEqual(["alpha/svc"]);
    const own = await rpc("query", "reviews:get", { reviewId: alpha.reviewId }, ALPHA_MEMBER, ALPHA);
    expect(own.status).toBe(200);
    expect(own.body.value.review.prTitle).toBe("alpha change");
    const wrote = await rpc("mutation", "repos:upsert", upsertArgs(91_002, "alpha"), ALPHA_MEMBER, ALPHA);
    expect(wrote.status).toBe(200);
    expect((await rows(ALPHA, "repositories")).some((r) => r.githubRepoId === 91_002)).toBe(true);

    // The other tenant: every kind of call is refused before its handler runs.
    for (const [kind, fn, args] of [
      ["query", "repos:list", {}],
      ["query", "reviews:get", { reviewId: beta.reviewId }],
      ["query", "reviews:listRecent", {}],
      ["query", "llm:poolStatus", {}],
      ["mutation", "repos:upsert", upsertArgs(92_666, "beta")],
      ["mutation", "rules:create", { rule: "Never log tokens", source: "manual", active: true }],
      ["action", "quality:archiveFixture", FIXTURE],
    ] as const) {
      const res = await rpc(kind, fn, args, ALPHA_MEMBER, BETA);
      expect(res.status, fn).toBe(403);
      expect(res.body.error.code, fn).toBe("shard_refused");
      expect(JSON.stringify(res.body), fn).not.toContain("beta change");
    }
    expect((await rows(BETA, "repositories")).map((r) => r.githubRepoId)).toEqual([92_001]);
    expect(await rows(BETA, "learnedRules")).toEqual([]);
    expect(await rows(BETA, "backtestFixtures")).toEqual([]);

    // The per-function URL form (`/api/query/<fn>?shard=`) is held to the same rule.
    const perFn = await SELF.fetch(`${BASE}/api/query/repos:list?shard=${encodeURIComponent(BETA)}`, { method: "POST", headers: ALPHA_MEMBER, body: "{}" });
    expect(perFn.status).toBe(403);
    expect(((await perFn.json()) as any).error.code).toBe("shard_refused");
  });
});

describe("a shard name that a client invents", () => {
  const shards = (env as unknown as { SHARD: DurableObjectNamespace }).SHARD;
  const exists = async (shard: string) => (await listDurableObjectIds(shards)).some((id) => id.equals(shards.idFromName(shard)));

  it("is refused over HTTP and makes no Durable Object", async () => {
    expect(await exists(ALPHA)).toBe(true);
    for (const shard of ["org:invented", "global:invented"]) {
      for (const headers of [JSON_ONLY, NO_ORG, ALPHA_MEMBER]) {
        expect(await rpc("query", "repos:list", {}, headers, shard), shard).toMatchObject({ status: 403, body: { error: { code: "shard_refused" } } });
      }
      expect(await exists(shard), shard).toBe(false);
    }
  });

  it("is refused to a socket unless the organization exists, and lookups are limited by address", async () => {
    // The test Worker has no Auth object, so the function is asked by itself.
    let looked = 0;
    const ask = async (shard: string, via: "http" | "socket", org: string | null = null, ipKey = "192.0.2.1") => {
      const [kind, key] = shard.split(":") as [string, string];
      return admitShard(org === null ? null : { subject: "ana", claims: { org } }, {
        shard, kind, key, via, ipKey, ip: ipKey, env: {},
        organizationExists: async (id, options) => {
          if ((await options?.limit?.()) !== true) throw new Error("limited");
          looked++;
          return id === "alpha";
        },
      });
    };
    expect(await ask("org:alpha", "socket")).toBe(true);
    expect(await ask("org:invented", "socket")).toBe(false);
    expect(await ask("global:main", "socket")).toBe(true);
    expect(await ask("global:invented", "socket")).toBe(false);
    expect(looked).toBe(2);
    // A caller's own organization costs no lookup, and HTTP makes none for another.
    expect(await ask("org:alpha", "http", "alpha")).toBe(true);
    expect(await ask("org:alpha", "http", "beta")).toBe(false);
    expect(looked).toBe(2);

    for (let i = 0; i < 60; i++) await ask(`org:invented-${i}`, "socket", null, "192.0.2.2");
    await expect(ask("org:invented-60", "socket", null, "192.0.2.2")).rejects.toThrow("limited");
    expect(await ask("org:alpha", "socket", null, "192.0.2.3")).toBe(true);
    // Many other addresses do not give a limited one its lookups back.
    for (let i = 0; i < 10_000; i++) {
      await ask("org:invented", "socket", null, `other-${i}`);
      if (i % 5_000 === 0) await expect(ask("org:invented", "socket", null, "192.0.2.2")).rejects.toThrow("limited");
    }
    await expect(ask("org:invented", "socket", null, "192.0.2.2")).rejects.toThrow("limited");
  });
});

describe("a GitHub installation is bound to the organization the page meant", () => {
  it("refuses the call when the token names another one by then, and binds nothing", async () => {
    const githubInstallationId = 77_001;
    await insert("global:main", "installations", { githubInstallationId, accountLogin: "alpha", accountType: "Organization", orgShardKey: "alpha", suspended: false, updatedAt: 1 });
    const owner = async () => (await rows("global:main", "installations")).find((r) => r.githubInstallationId === githubInstallationId)?.orgShardKey;
    for (const fn of ["installations:linkToActiveOrg", "installations:syncFromGitHub"]) {
      const res = await rpc("action", fn, { githubInstallationId, organizationId: "alpha" }, member("beta"), "global:main");
      expect(res.body.error, fn).toMatchObject({ code: "Forbidden", message: expect.stringContaining("changed meanwhile") });
      expect(await owner(), fn).toBe("alpha");
    }
    const same = await rpc("action", "installations:linkToActiveOrg", { githubInstallationId, organizationId: "alpha" }, ALPHA_MEMBER, "global:main");
    // The organization is the right one: what is missing is the proof of access (installation-link.test.ts).
    expect(same.body.error).toMatchObject({ code: "Forbidden", message: expect.stringContaining("needs a GitHub sign-in") });
  });
});

describe("POST /mcp is scoped to the caller's organization", () => {
  it("401 without a token, 403 without an org claim", async () => {
    const anonymous = await mcp("?org=alpha", JSON_ONLY);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe(-32001);

    for (const query of ["?org=alpha", ""]) {
      const noOrg = await mcp(query, NO_ORG);
      expect(noOrg.status, query).toBe(403);
      expect(noOrg.body).toMatchObject({ jsonrpc: "2.0", error: { code: -32003 } });
    }
  });

  it("serves org:alpha to its member (named or implied) and refuses org:beta however it is named", async () => {
    for (const query of ["?org=alpha", "?org=org:alpha", "?shard=org%3Aalpha", ""]) {
      const res = await mcp(query, ALPHA_MEMBER);
      expect(res.status, query).toBe(200);
      const reviews = res.body.result.structuredContent.result.reviews;
      expect(reviews.map((r: any) => r.reviewId), query).toEqual([alpha.reviewId]);
    }

    for (const [query, headers] of [
      ["?org=beta", ALPHA_MEMBER],
      ["?org=org:beta", ALPHA_MEMBER],
      ["?shard=org%3Abeta", ALPHA_MEMBER],
      ["?org=global:main", ALPHA_MEMBER],
      ["", { ...ALPHA_MEMBER, "x-prunae-org": "beta" }],
    ] as const) {
      const res = await mcp(query, headers);
      expect(res.status, query || "x-prunae-org").toBe(403);
      expect(res.body, query || "x-prunae-org").toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32003 } });
      expect(JSON.stringify(res.body)).not.toContain(beta.reviewId);
    }
  });
});

describe("GET /traces/<reviewId> is scoped to the caller's organization", () => {
  it("401 without a token, 403 without an org claim", async () => {
    expect((await trace(`${alpha.reviewId}?org=alpha`)).status).toBe(401);
    const noOrg = await trace(`${alpha.reviewId}?org=alpha`, NO_ORG);
    expect(noOrg.status).toBe(403);
    expect(noOrg.body).toMatchObject({ error: "forbidden" });
    expect((await trace(alpha.reviewId, NO_ORG)).status).toBe(403);
  });

  it("serves org:alpha's trace to its member and never org:beta's", async () => {
    for (const query of ["?org=alpha", "?shard=org%3Aalpha", ""]) {
      const res = await trace(`${alpha.reviewId}${query}`, ALPHA_MEMBER);
      expect(res.status, query).toBe(200);
      expect(res.body).toEqual({ tenant: "alpha" });
    }

    for (const [path, headers] of [
      [`${beta.reviewId}?org=beta`, ALPHA_MEMBER],
      [`${beta.reviewId}?shard=org%3Abeta`, ALPHA_MEMBER],
      [`${alpha.reviewId}?org=beta`, ALPHA_MEMBER],
      [beta.reviewId, { ...ALPHA_MEMBER, "x-prunae-org": "beta" }],
    ] as const) {
      const res = await trace(path, headers);
      expect(res.status, path).toBe(403);
      expect(res.body).toMatchObject({ error: "forbidden" });
    }
    // Beta's review id under the caller's own org is simply not there: no cross-tenant lookup happens.
    expect((await trace(beta.reviewId, ALPHA_MEMBER)).status).toBe(404);
  });
});
