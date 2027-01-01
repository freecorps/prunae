// The weekly digest end to end in workerd: who gets it, the code that confirms an address, and that a week goes out once.
import { setEmailTransport, type OutboundMessage } from "@freecorps/ember-email";
import { SELF, env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { weekEnd } from "../ember/digestEmail.ts";

const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
const DAY = 86_400_000;
const sent: OutboundMessage[] = [];
let seq = 0;

async function api(path: string, body?: unknown): Promise<any> {
  return (await SELF.fetch(`http://prunae.test/api/_ember/${path}`, { method: body ? "POST" : "GET", headers: ADMIN, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
}
async function ok(path: string, body?: unknown): Promise<any> {
  const result = await api(path, body);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  return result.value;
}
async function until<T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("timed out");
}
const to = (address: string) => sent.filter(m => m.to.some(t => t.email === address));
const rows = async (shard: string, table: string): Promise<any[]> => {
  const value = await ok(`data/list?shard=${encodeURIComponent(shard)}&table=${table}&limit=200`);
  return value.page ?? value.rows ?? value;
};

async function setup() {
  const org = `digest-${Date.now().toString(36)}-${++seq}`;
  const shard = `org:${org}`;
  let auth = 0;
  const replicate = async (changes: { op: string; table: string; id: string; doc?: unknown }[]) => {
    const prev = auth;
    const stub: any = env.SHARD.get(env.SHARD.idFromName(shard));
    const out = await stub.mutation(shard, "_ember:replicaApply", { source: "auth", prev, rows: changes.map(r => ({ ...r, seq: ++auth })) }, null, true);
    expect(out, JSON.stringify(out)).toMatchObject({ ok: true });
  };
  await replicate([
    { op: "upsert", table: "auth:organization", id: org, doc: { id: org, name: `Acme ${seq}` } },
    ...["ana", "bia"].map(id => ({ op: "upsert", table: "auth:member", id: `m-${id}`, doc: { id: `m-${id}`, organizationId: org, userId: id, role: "member" } })),
  ]);
  const call = (fn: string, args: unknown = {}, subject = "ana") => api("run", { fn: `digestEmail:${fn}`, args, shard, as: { subject, claims: { org } } });
  const value = async (fn: string, args: unknown = {}, subject = "ana") => {
    const result = await call(fn, args, subject);
    expect(result.ok, JSON.stringify(result)).toBe(true);
    return result.value;
  };
  const address = (name: string) => `${name}@${org}.test`;
  /** The code of the `n`th email to `name`. */
  const code = (name: string, n = 1) => until(() => to(address(name))[n - 1]?.text?.match(/\b\d{6}\b/)?.[0]);
  const subscribe = async (name: string) => {
    await value("requestCode", { address: address(name) }, name);
    expect(await value("confirm", { code: await code(name) }, name)).toBe("confirmed");
  };
  const review = async (startedAt: number) => {
    const repoId = await ok("data/insert", { shard, table: "repositories", doc: { githubRepoId: 1, owner: org, name: "app", fullName: `${org}/app`, defaultBranch: "main", enabled: true, autoReview: true, timeBudgetSeconds: 300, updatedAt: 1 } });
    await ok("data/insert", { shard, table: "reviews", doc: { repoId: typeof repoId === "string" ? repoId : repoId.id ?? repoId._id, prNumber: 1, prTitle: "Add totals", prAuthor: "ana", headSha: "a".repeat(40), baseSha: "b".repeat(40), status: "completed", verdict: "approve", trigger: "opened", startedAt, completedAt: startedAt + 1000, filesChanged: 1, filesReviewed: 1, filesSkipped: 0, findingsPosted: 0, totalInputTokens: 0, totalCachedTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, estimatedUsd: 0, estimatedPlanCredits: 0 } });
  };
  const run = (at: number) => ok("run", { fn: "digestEmail:runWeekly", args: { until: at }, shard });
  return { org, shard, call, value, address, code, subscribe, review, run, replicate };
}

describe("weekly digest emails", () => {
  beforeAll(() => setEmailTransport(() => ({ send: async message => { sent.push(message); return { messageId: `m${sent.length}` }; } })));
  afterAll(() => setEmailTransport(null));

  it("dates a week by its last Monday 12:00 UTC", () => {
    const monday = Date.UTC(2027, 0, 4, 12);
    expect([weekEnd(monday), weekEnd(monday + 6 * DAY), weekEnd(monday - 1)]).toEqual([monday, monday, monday - 7 * DAY]);
  });

  it("turns on only with the code sent to the address", async () => {
    const t = await setup();
    expect(await t.value("get")).toEqual({ available: true, address: null, pending: null });
    for (const address of ["ana", "a b@x.test", "ana@x.test,eve@x.test", "1+ana@users.noreply.github.com"]) expect((await t.call("requestCode", { address })).ok).toBe(false);
    expect((await t.call("requestCode", { address: "eve@x.test" }, "eve")).ok).toBe(false);

    await t.value("requestCode", { address: t.address("ana") });
    const code = await t.code("ana");
    expect(JSON.stringify(await t.value("get"))).not.toContain(code);
    expect(await t.value("get")).toMatchObject({ address: null, pending: t.address("ana") });
    // Another member's code is their own.
    expect(await t.value("confirm", { code }, "bia")).toBe("expired");
    const wrong = code === "000000" ? "000001" : "000000";
    expect(await t.value("confirm", { code: wrong })).toBe("wrong");
    expect(await t.value("confirm", { code })).toBe("confirmed");
    expect(await t.value("get")).toMatchObject({ address: t.address("ana"), pending: null });
    await t.value("turnOff");
    expect(await t.value("get")).toMatchObject({ address: null, pending: null });
  });

  it("gives up on a code after five tries, and sends five a day", async () => {
    const t = await setup();
    await t.value("requestCode", { address: t.address("ana") });
    const code = await t.code("ana");
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 4; i++) expect(await t.value("confirm", { code: wrong })).toBe("wrong");
    expect(await t.value("confirm", { code: wrong })).toBe("expired");
    expect(await t.value("confirm", { code })).toBe("expired");
    for (let i = 0; i < 4; i++) {
      await t.value("requestCode", { address: t.address("ana") });
      await t.value("turnOff"); // does not reset the limit
    }
    expect((await t.call("requestCode", { address: t.address("ana") })).ok).toBe(false);
  });

  it("sends a week once, to members who confirmed", async () => {
    const t = await setup();
    const at = weekEnd(Date.now());
    await t.subscribe("ana");
    await t.subscribe("bia");
    await t.replicate([{ op: "delete", table: "auth:member", id: "m-bia" }]);
    await ok("run", { fn: "outboundWebhooks:createEndpoint", args: { url: "https://hooks.example.com/weekly", events: ["digest.weekly"] }, shard: t.shard, as: { subject: "ana", claims: { org: t.org } } });
    // No reviews, no digest; and the week is still open.
    await t.run(at);
    await t.review(at - DAY);
    await t.run(at);
    await t.run(at);
    const mail = await until(() => to(t.address("ana"))[1]);
    expect(mail.subject).toContain(`Acme`);
    expect(mail.html).toContain("https://dashboard.test/#/settings");
    expect(mail.text).toContain("Reviews run: 1 (1 completed, 0 failed)");
    expect(await rows(t.shard, "digestSubscriptions")).toHaveLength(1);
    // The next week, without a review, is silent.
    await t.run(at + 7 * DAY);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(to(t.address("ana"))).toHaveLength(2);
    expect(to(t.address("bia"))).toHaveLength(1);
    const deliveries = await ok("run", { fn: "outboundWebhooks:listDeliveries", args: {}, shard: t.shard, as: { subject: "ana", claims: { org: t.org } } });
    expect(deliveries.page ?? deliveries.deliveries ?? deliveries).toHaveLength(1);
  });

  it("reaches every organization from the cron's action", async () => {
    const t = await setup();
    await t.subscribe("ana");
    await t.review(weekEnd(Date.now()) - DAY);
    await ok("run", { fn: "digestEmail:startWeekly", args: {}, shard: "global:main" });
    expect((await until(() => to(t.address("ana"))[1])).subject).toContain("weekly digest");
  });
});
