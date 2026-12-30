// Linking a GitHub App installation to an organization needs GitHub's confirmation of what the caller may do with it.
import { env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signGitHubPayload } from "../src/github/signature.ts";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const USER_TOKEN = "ghu_caller";
const APP_TOKEN = "ghs_installation";
const LINK = "installations:linkToActiveOrg";
const SYNC = "installations:syncFromGitHub";

type Account = { id: number; login: string; type: "Organization" | "User" };
type Json = (url: URL) => unknown;

const originalFetch = globalThis.fetch;
const testEnv = env as unknown as Record<string, unknown>;
/** GitHub's answer per path, for the user's token or the App's. A missing path answers 404, a number is a status. */
let github: { user: Record<string, unknown>; app: Record<string, unknown> };
let calls: string[];
let privateKey: string;
let nextId = 71_000;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
});

beforeEach(() => {
  testEnv.GITHUB_APP_PRIVATE_KEY = privateKey;
  github = { user: {}, app: {} };
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== "api.github.com") return originalFetch(input, init);
    calls.push(url.pathname + url.search);
    if (url.pathname.endsWith("/access_tokens")) {
      return Response.json({ token: APP_TOKEN, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    }
    const bearer = new Headers(init?.headers).get("authorization");
    const answers = bearer === `Bearer ${USER_TOKEN}` ? github.user : bearer === `Bearer ${APP_TOKEN}` ? github.app : {};
    const answer = answers[url.pathname] ?? 404;
    if (typeof answer === "number") return Response.json({ message: "no" }, { status: answer });
    return Response.json(typeof answer === "function" ? (answer as Json)(url) : answer);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete testEnv.GITHUB_APP_PRIVATE_KEY;
});

async function call(fn: string, org: string, args: Record<string, unknown>) {
  const res = await SELF.fetch(`${BASE}/api/action`, {
    method: "POST",
    headers: { authorization: `Bearer user:ana|ana@example.com|Ana|${org}`, "content-type": "application/json" },
    body: JSON.stringify({ fn, args, shard: "global:main" }),
  });
  return { status: res.status, text: await res.text() };
}

/** Installs the App through GitHub's webhook, and returns the installation with one private repository. */
async function install(type: Account["type"] = "Organization") {
  const id = nextId++;
  const account: Account = { id: id + 100_000, login: `Owner-${id}`, type };
  const repo = { id: id + 200_000, full_name: `${account.login}/secret` };
  const body = JSON.stringify({ action: "created", installation: { id, account, suspended_at: null }, repositories: [repo] });
  const res = await SELF.fetch(`${BASE}/webhooks/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "installation",
      "x-github-delivery": `link-${id}`,
      "x-hub-signature-256": await signGitHubPayload("whsec_test_prunae", body),
    },
    body,
  });
  expect(res.status).toBe(202);
  return { id, account, repo, unlinkedKey: account.login.toLowerCase() };
}
type Installed = Awaited<ReturnType<typeof install>>;

/** The caller can see the installation: what GitHub answers to anyone who can read one of its repositories. */
function listed({ id, account }: Installed) {
  github.user["/user/installations"] = { total_count: 1, installations: [{ id, account, suspended_at: null }] };
}

function orgRole({ account }: Installed, role: "admin" | "member", state = "active") {
  github.user[`/user/memberships/orgs/${account.login}`] = { state, role, organization: { id: account.id, login: account.login } };
}

function repositories({ id, repo }: Installed, admin: boolean, total = 1) {
  github.user[`/user/installations/${id}/repositories`] = { total_count: 1, repositories: [{ ...repo, permissions: { admin, pull: true } }] };
  github.app["/installation/repositories"] = { total_count: total, repositories: [repo] };
}

async function linkedTo(id: number): Promise<string | undefined> {
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, {
    method: "POST",
    headers: ADMIN,
    body: JSON.stringify({ fn: "installations:resolveByInstallationId", args: { githubInstallationId: id }, shard: "global:main" }),
  });
  return ((await res.json()) as any).value?.orgShardKey;
}

async function repoNames(org: string): Promise<string[]> {
  const res = await SELF.fetch(`${BASE}/api/_ember/data/list?shard=org:${org}&table=repositories&limit=200`, { headers: ADMIN });
  const { value } = (await res.json()) as any;
  return (value.page ?? value.rows ?? value).map((r: any) => r.fullName);
}

describe.each([LINK, SYNC])("%s", (fn) => {
  const token = { githubAccessToken: USER_TOKEN };

  async function refused(target: Installed, args: Record<string, unknown>, message: RegExp, keeps = target.unlinkedKey) {
    const org = `outsider-${target.id}`;
    const res = await call(fn, org, { githubInstallationId: target.id, ...args });
    expect(res.status, res.text).toBeGreaterThanOrEqual(400);
    expect(res.text).toMatch(message);
    expect(res.text).not.toContain(USER_TOKEN);
    expect(await linkedTo(target.id)).toBe(keeps);
    expect(await repoNames(org)).toEqual([]);
  }

  it("refuses without a GitHub token", async () => {
    const target = await install();
    await refused(target, {}, /needs a GitHub sign-in/);
    await refused(target, { githubAccessToken: "  " }, /needs a GitHub sign-in/);
    expect(calls).toEqual([]);
  });

  it("refuses when GitHub errors, cannot be reached, or does not list the installation", async () => {
    const target = await install();
    for (const status of [401, 403, 500]) {
      github.user["/user/installations"] = status;
      await refused(target, token, new RegExp(`HTTP ${status}`));
    }
    github.user["/user/installations"] = () => {
      throw new TypeError("network");
    };
    await refused(target, token, /Could not reach GitHub/);
    github.user["/user/installations"] = { total_count: 0, installations: [] };
    orgRole(target, "admin");
    await refused(target, token, /does not have access/);
  });

  it("refuses a first link by someone who can only read a repository", async () => {
    const target = await install();
    listed(target);
    orgRole(target, "member");
    repositories(target, false);
    await refused(target, token, /Only an owner/);
  });

  it("refuses a first link by an admin of only some of the repositories, or of none", async () => {
    const target = await install();
    listed(target);
    repositories(target, true, 2);
    await refused(target, token, /Only an owner/);
    github.user[`/user/installations/${target.id}/repositories`] = { total_count: 0, repositories: [] };
    github.app["/installation/repositories"] = { total_count: 0, repositories: [] };
    await refused(target, token, /Only an owner/);
  });

  it("refuses a pending owner, and a membership of another organization", async () => {
    const target = await install();
    listed(target);
    orgRole(target, "admin", "pending");
    await refused(target, token, /Only an owner/);
    github.user[`/user/memberships/orgs/${target.account.login}`] = { state: "active", role: "admin", organization: { id: 1 } };
    await refused(target, token, /Only an owner/);
  });

  it("links for an organization owner, reading every page of installations", async () => {
    const target = await install();
    const filler = { id: 1, account: { id: 1, login: "other", type: "Organization" } };
    github.user["/user/installations"] = (url: URL) => ({
      installations: url.searchParams.get("page") === "2" ? [{ id: target.id, account: target.account }] : Array(100).fill(filler),
    });
    orgRole(target, "admin");
    repositories(target, true);
    const org = `team-${target.id}`;
    const res = await call(fn, org, { githubInstallationId: target.id, ...token });
    expect(res.status, res.text).toBe(200);
    expect(await linkedTo(target.id)).toBe(org);
    expect(await repoNames(org)).toEqual([target.repo.full_name.toLowerCase()]);
  });

  it("links for an admin of every repository when GitHub does not tell the organization role", async () => {
    const target = await install();
    listed(target);
    github.user[`/user/memberships/orgs/${target.account.login}`] = 403;
    repositories(target, true);
    const res = await call(fn, `team-${target.id}`, { githubInstallationId: target.id, ...token });
    expect(res.status, res.text).toBe(200);
    expect(await linkedTo(target.id)).toBe(`team-${target.id}`);
  });

  it("links a personal account only for that account", async () => {
    const target = await install("User");
    listed(target);
    repositories(target, true);
    github.user["/user"] = { id: target.account.id + 1 };
    await refused(target, token, /Only an owner/);
    github.user["/user"] = { id: target.account.id };
    const res = await call(fn, `me-${target.id}`, { githubInstallationId: target.id, ...token });
    expect(res.status, res.text).toBe(200);
    expect(await linkedTo(target.id)).toBe(`me-${target.id}`);
  });

  it("links before the installation webhook arrives", async () => {
    const id = nextId++;
    const target: Installed = {
      id,
      account: { id: id + 100_000, login: `Early-${id}`, type: "Organization" },
      repo: { id: id + 200_000, full_name: `Early-${id}/app` },
      unlinkedKey: `early-${id}`,
    };
    listed(target);
    orgRole(target, "admin");
    repositories(target, true);
    const res = await call(fn, `team-${id}`, { githubInstallationId: id, ...token });
    expect(res.status, res.text).toBe(200);
    expect(await linkedTo(id)).toBe(`team-${id}`);
  });

  it("lets a member refresh a link to their own organization, but not without access", async () => {
    const target = await install();
    listed(target);
    orgRole(target, "admin");
    repositories(target, true);
    const org = `team-${target.id}`;
    expect((await call(fn, org, { githubInstallationId: target.id, ...token })).status).toBe(200);
    orgRole(target, "member");
    repositories(target, false);
    expect((await call(fn, org, { githubInstallationId: target.id, ...token })).status).toBe(200);
    expect((await call(fn, org, { githubInstallationId: target.id })).status).toBeGreaterThanOrEqual(400);
    expect(await linkedTo(target.id)).toBe(org);
  });

  it("does not move an existing link for an admin of every repository", async () => {
    const target = await install();
    listed(target);
    orgRole(target, "admin");
    repositories(target, true);
    const org = `team-${target.id}`;
    expect((await call(fn, org, { githubInstallationId: target.id, ...token })).status).toBe(200);
    orgRole(target, "member");
    await refused(target, token, /already linked to another organization/, org);
  });
});

describe("moving a link", () => {
  it("only syncFromGitHub moves it, for an owner; following a setup link never does", async () => {
    const target = await install();
    listed(target);
    orgRole(target, "admin");
    repositories(target, true);
    const args = { githubInstallationId: target.id, githubAccessToken: USER_TOKEN };
    expect((await call(LINK, `first-${target.id}`, args)).status).toBe(200);
    const link = await call(LINK, `second-${target.id}`, args);
    expect(link.status).toBeGreaterThanOrEqual(400);
    expect(link.text).toMatch(/already linked to another organization/);
    expect(await linkedTo(target.id)).toBe(`first-${target.id}`);
    expect((await call(SYNC, `second-${target.id}`, args)).status).toBe(200);
    expect(await linkedTo(target.id)).toBe(`second-${target.id}`);
  });

  /** What an organization's own row of the repository reads from GitHub. */
  async function reads(target: Installed, org: string): Promise<unknown> {
    const shard = `org:${org}`;
    const rows = await SELF.fetch(`${BASE}/api/_ember/data/list?shard=${shard}&table=repositories&limit=200`, { headers: ADMIN });
    const { value } = (await rows.json()) as any;
    const row = (value.page ?? value.rows ?? value).find((r: any) => r.fullName === target.repo.full_name.toLowerCase());
    expect(row, `${org} keeps a row`).toBeDefined();
    const res = await SELF.fetch(`${BASE}/api/_ember/run`, {
      method: "POST",
      headers: ADMIN,
      body: JSON.stringify({ fn: "quality:collectPeerComments", args: { repoId: row._id, prNumber: 1 }, shard }),
    });
    const body = await res.text();
    expect(res.status, body).toBe(200);
    return JSON.parse(body).value;
  }

  it("takes GitHub access with it, and a row added by name gives none", async () => {
    const target = await install();
    listed(target);
    orgRole(target, "admin");
    repositories(target, true);
    for (const name of [target.repo.full_name, target.repo.full_name.toLowerCase()]) github.app[`/repos/${name}/pulls/1/comments`] = [];
    const args = { githubInstallationId: target.id, githubAccessToken: USER_TOKEN };
    const [first, second, third] = [`first-${target.id}`, `second-${target.id}`, `third-${target.id}`];
    expect((await call(LINK, first, args)).status).toBe(200);
    expect(await reads(target, first)).toEqual({ collected: 0 });
    expect((await call(SYNC, second, args)).status).toBe(200);
    expect(await reads(target, second)).toEqual({ collected: 0 });
    expect(await reads(target, first)).toEqual({ collected: 0, skipped: "github_unavailable" });

    const [owner, name] = target.repo.full_name.split("/");
    const upsert = await SELF.fetch(`${BASE}/api/mutation`, {
      method: "POST",
      headers: { authorization: `Bearer user:ana|ana@example.com|Ana|${third}`, "content-type": "application/json" },
      body: JSON.stringify({
        fn: "repos:upsert",
        args: { githubRepoId: target.repo.id, owner, name, defaultBranch: "main", enabled: true, autoReview: true },
        shard: `org:${third}`,
      }),
    });
    expect(upsert.status, await upsert.text()).toBe(200);
    expect(await reads(target, third)).toEqual({ collected: 0, skipped: "github_unavailable" });
  });
});
