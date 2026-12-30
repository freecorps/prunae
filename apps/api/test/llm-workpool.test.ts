import type { LlmError } from "../src/llm/errors.ts";
import { monthlyWindow } from "../ember/usage.ts";
import { governedStream } from "../ember/llm.ts";
import { SlotLine, STALE_TICKET_MS } from "../src/llm/slotLine.ts";
import { laneCapacity } from "../ember/endpoints.ts";
import { SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BASE = "http://prunae.test";
const ADMIN = { authorization: "Bearer admin-secret", "content-type": "application/json" };
/** A signed-in member of `shard`'s organization (test tokens: `user:<sub>|<email>|<name>|<org>`). */
const userOf = (shard: string) => ({
  authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});
const LLM_HOST = "https://llm.test/v1";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function rpc(kind: "query" | "mutation", fn: string, args: unknown, shard: string) {
  const res = await SELF.fetch(`${BASE}/api/${kind}`, {
    method: "POST",
    headers: userOf(shard),
    body: JSON.stringify({ fn, args, shard }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

async function ok(kind: "query" | "mutation", fn: string, args: unknown, shard: string): Promise<any> {
  const res = await rpc(kind, fn, args, shard);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.value;
}

/** Runs any (also internal) function on a shard through Ember's admin run API. */
async function run(fn: string, args: unknown, shard: string): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: ADMIN, body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last value: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// A scripted LLM provider behind `https://llm.test` (the shard's actions run in this isolate).
// ---------------------------------------------------------------------------------------------------------------

const USAGE = {
  prompt_tokens: 1000,
  completion_tokens: 200,
  prompt_tokens_details: { cached_tokens: 400 },
  completion_tokens_details: { reasoning_tokens: 50 },
};

function sseCompletion(text: string, model = "deepseek-v4.1-flash"): Response {
  const data = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`;
  const body = [
    data({ id: "c1", model, choices: [{ index: 0, delta: { role: "assistant", content: text } }] }),
    data({ id: "c1", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: USAGE }),
    "data: [DONE]\n\n",
  ].join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface ProviderCall {
  tag: string;
  url: string;
  authorization: string | null;
}

type Script = (tag: string, nth: number) => Response | Promise<Response>;

function fakeProvider(script: Script = (tag) => sseCompletion(`ok:${tag}`)) {
  const realFetch = globalThis.fetch;
  const calls: ProviderCall[] = [];
  let release!: () => void;
  let gate: Promise<void> = Promise.resolve();
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(LLM_HOST)) return realFetch(input, init);
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const tag = body.messages[body.messages.length - 1]!.content;
    const headers = new Headers(init?.headers);
    calls.push({ tag, url, authorization: headers.get("authorization") });
    await gate;
    return script(tag, calls.filter((c) => c.tag === tag).length);
  });
  return {
    calls,
    spy,
    /** Holds every provider response until `open()`. */
    hold() {
      gate = new Promise<void>((resolve) => (release = resolve));
    },
    open() {
      release?.();
      gate = Promise.resolve();
    },
  };
}

function request(tag: string, model = "deepseek-v4.1-flash") {
  return { model, reasoningMode: "none", messages: [{ role: "system", content: "test" }, { role: "user", content: tag }] };
}

async function createEndpoint(shard: string, args: Record<string, unknown>): Promise<string> {
  return ok("mutation", "endpoints:create", args, shard);
}

const poolStatus = (shard: string, endpointId?: string) =>
  ok("query", "llm:poolStatus", endpointId ? { endpointId } : {}, shard);
const workStatus = (shard: string, workId: string) => ok("query", "llm:workStatus", { workId }, shard);
const idle = (status: any) => status.stats.running === 0 && status.stats.pending === 0;

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------

describe("RouterPlus Pass", () => {
  it("applies plan caps, switches review roles atomically and keeps the chat assignment", async () => {
    const shard = "org:routerplus";
    const chat = { role: "chat", model: "existing", reasoning: "high" };
    await ok("mutation", "endpoints:setModelRoles", { roles: [chat] }, shard);
    const input = { name: "Pass", provider: "routerplus", secretRef: "ROUTERPLUS_API_KEY", planId: "pass" };
    const endpointId = await createEndpoint(shard, { ...input, useForReviews: true });
    const view = () => ok("query", "endpoints:get", { endpointId }, shard);
    expect(await view()).toMatchObject({
      provider: "routerplus", baseUrl: "https://api.routerplus.com/v1", planLabel: "Pass", maxConcurrency: 5,
      headroomSlots: 1, lanes: { chat: 5, review: 4 }, hasSecretRef: true,
    });
    expect(await view()).not.toHaveProperty("secretRef");
    expect(await ok("query", "endpoints:getModelRoles", {}, shard)).toEqual([
      chat, ...["review", "critique"].map(role => ({ role, endpointId, model: "deepseek/deepseek-v4.1-flash-1214", reasoning: "auto" })),
    ]);
    for (const patch of [{ maxConcurrency: 6 }, { planId: "plus" }, { planId: null }, { baseUrl: "https://example.com" }, { secretRef: "" }]) {
      expect((await rpc("mutation", "endpoints:update", { endpointId, ...patch }, shard)).status).not.toBe(200);
    }
    for (const [planId, maxConcurrency] of [["pass-plus", 10], ["pass-max", 20]] as const) {
      await ok("mutation", "endpoints:update", { endpointId, planId }, shard);
      expect(await view()).toMatchObject({ planId, maxConcurrency, headroomSlots: 2 });
    }
  });

  it("activates a Pass alongside Eco, reuses it on setup retries and isolates their usage histories", async () => {
    const shard = "org:pass-onboarding";
    const eco = await createEndpoint(shard, { provider: "opendesign", name: "Eco", secretRef: "OPENDESIGN_API_KEY" });
    const oldRoles = ["review", "critique"].map(role => ({ role, endpointId: eco, model: "deepseek-v4.1-flash-eco", reasoning: "auto" }));
    await ok("mutation", "endpoints:setModelRoles", { roles: oldRoles }, shard);
    const input = { provider: "routerplus", name: "Pass", planId: "pass", secretRef: "ROUTERPLUS_API_KEY", reusePass: true };
    const pass = await createEndpoint(shard, { ...input, useForReviews: false });
    expect(await ok("query", "endpoints:getModelRoles", {}, shard)).toEqual(oldRoles);
    expect(await createEndpoint(shard, { ...input, useForReviews: true })).toBe(pass);
    const roles = await ok("query", "endpoints:getModelRoles", {}, shard);
    expect(roles).toEqual(oldRoles.map(r => ({ ...r, endpointId: pass, model: "deepseek/deepseek-v4.1-flash-1214" })));
    for (const patch of [
      { endpointId: eco, provider: "routerplus", planId: "pass", secretRef: input.secretRef },
      { endpointId: pass, provider: "opendesign", planId: "go", secretRef: "OPENDESIGN_API_KEY" },
    ]) {
      const res = await rpc("mutation", "endpoints:update", patch, shard);
      expect(res.status).not.toBe(200);
      expect(JSON.stringify(res.body)).toContain("separate endpoint");
    }
  });

  it("retries a spent Eco review with the Pass key, model and usage ledger", async () => {
    const shard = "org:routerplus-retry";
    const pass = await createEndpoint(shard, {
      name: "Pass", provider: "routerplus", secretRef: "ROUTERPLUS_API_KEY", planId: "pass",
    });
    const eco = await createEndpoint(shard, {
      name: "Eco", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", fallbackEndpointId: pass,
    });
    let usedPass = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(LLM_HOST)) {
        return Response.json({ error: { type: "insufficient_quota" } }, { status: 429 });
      }
      usedPass = url === "https://api.routerplus.com/v1/chat/completions" &&
        new Headers(init?.headers).get("authorization") === "Bearer routerplus-test-only" &&
        JSON.parse(String(init?.body)).model === "deepseek/deepseek-v4.1-flash-1214";
      return sseCompletion("ok", "upstream-alias");
    });
    await run("llm:schedule", { endpointId: eco, stage: "review_part", request: request("test", "deepseek-v4.1-flash-eco") }, shard);
    await waitFor(() => poolStatus(shard), (s) => idle(s) && s.stats.totals.enqueued >= 2);
    expect(usedPass).toBe(true);
    const [usage] = await ok("query", "usage:summaryByEndpoint", { endpointId: pass }, shard);
    expect(usage.monthly).toMatchObject({ calls: 1, inputTokens: 1000, cachedInputTokens: 400, outputTokens: 200 });
    expect(usage.monthly.estimatedPlanCredits).toBeCloseTo((600 * 0.3 + 400 * 0.006 + 200 * 1.2) / 1e6, 10);
  });

  it("sums the actual billing month, including calls older than a week and excluding the previous cycle", async () => {
    const shard = "org:routerplus-month";
    const planStartedAt = Date.UTC(2026, 0, 31, 12);
    const start = Date.UTC(2026, 1, 28, 12);
    const end = Date.UTC(2026, 2, 31, 12);
    const now = end - 1;
    expect(monthlyWindow(now, planStartedAt)).toEqual({ start, end, aligned: true });
    expect(monthlyWindow(end, planStartedAt).start).toBe(end);
    expect(monthlyWindow(now)).toEqual({ start: now - 30 * DAY, end: now, aligned: false });
    const endpointId = await createEndpoint(shard, {
      name: "Pass", provider: "routerplus", secretRef: "ROUTERPLUS_API_KEY", planId: "pass", planStartedAt,
    });
    for (const createdAt of [start - 1, start, now, end]) {
      await run("usage:record", {
        endpointId, createdAt, stage: "review_part", model: "deepseek/deepseek-v4.1-flash-1214", inputTokens: 100,
        cachedInputTokens: 75, outputTokens: 10, reasoningTokens: 0, estimatedUsd: 1, estimatedPlanCredits: 1, durationMs: 10,
      }, shard);
    }
    const [usage] = await ok("query", "usage:summaryByEndpoint", { endpointId, now }, shard);
    expect(usage.monthly).toMatchObject({ start, end, aligned: true, calls: 2, inputTokens: 200, estimatedPlanCredits: 2 });
    expect(usage.sevenDay.calls).toBe(1);
  });
});

describe("llm endpoints", () => {
  const shard = "org:endpoints-crud";

  it("applies OpenDesign plan presets, derives headroom and never returns the secret reference", async () => {
    const expected = { go: 10, plus: 20, pro: 30, max: 50 } as const;
    const ids: Record<string, string> = {};
    for (const [plan, cap] of Object.entries(expected)) {
      ids[plan] = await createEndpoint(shard, {
        name: `opendesign-${plan}`,
        provider: "opendesign",
        planId: plan.toUpperCase(),
        secretRef: "OPENDESIGN_API_KEY",
      });
      const view = await ok("query", "endpoints:get", { endpointId: ids[plan] }, shard);
      expect(view).toMatchObject({
        provider: "opendesign",
        planId: plan,
        baseUrl: "https://amr-link.open-design.ai/v1",
        maxConcurrency: cap,
        headroomSlots: 2,
        costScale: 1,
        enabled: true,
        hasSecretRef: true,
        secretRefHint: "OPEN…_KEY",
        lanes: { chat: cap, review: cap - 2, background: cap - 2 },
      });
      expect(view.planLabel).toBe(plan[0]!.toUpperCase() + plan.slice(1));
    }

    // Explicit cap without a plan: headroom = clamp(floor(cap / 4), 1, 2).
    const small = await createEndpoint(shard, {
      name: "openai-small",
      provider: "openai",
      secretRef: "OPENAI_API_KEY",
      maxConcurrency: 3,
    });
    expect(await ok("query", "endpoints:get", { endpointId: small }, shard)).toMatchObject({
      maxConcurrency: 3,
      headroomSlots: 1,
      lanes: { chat: 3, review: 2, background: 2 },
    });

    const list = await ok("query", "endpoints:list", {}, shard);
    expect(list).toHaveLength(5);
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain("OPENDESIGN_API_KEY");
    expect(serialized).not.toContain("OPENAI_API_KEY");
    for (const endpoint of list) expect(endpoint).not.toHaveProperty("secretRef");

    // Backend actions still see the full row.
    const internalRow = await run("endpoints:getInternal", { endpointId: ids.go }, shard);
    expect(internalRow.secretRef).toBe("OPENDESIGN_API_KEY");
  });

  it("validates secrets, plans and URLs without echoing secret values", async () => {
    const rawKey = "sk-live-0123456789abcdefghij";
    for (const args of [
      { name: "raw-key", provider: "openai", secretRef: rawKey },
      { name: "github-secret", provider: "openai", secretRef: "GITHUB_APP_PRIVATE_KEY" },
      { name: "bad-plan", provider: "opendesign", secretRef: "OPENDESIGN_API_KEY", planId: "ultra" },
      { name: "plain-http", provider: "openai-compatible", secretRef: "", baseUrl: "http://llm.internal/v1" },
      { name: "no-url", provider: "openai-compatible", secretRef: "" },
      { name: "bad-headroom", provider: "openai", secretRef: "OPENAI_API_KEY", maxConcurrency: 4, headroomSlots: 4 },
    ]) {
      const res = await rpc("mutation", "endpoints:create", args, shard);
      expect(res.status, `${args.name}: ${JSON.stringify(res.body)}`).not.toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(rawKey);
    }
  });

  it("updates plans, caps and headroom, and removes endpoints", async () => {
    const endpointId = await createEndpoint(shard, {
      name: "upgradable",
      provider: "opendesign",
      planId: "go",
      secretRef: "OPENDESIGN_API_KEY",
    });
    await ok("mutation", "endpoints:update", { endpointId, planId: "pro", planStartedAt: 1_700_000_000_000 }, shard);
    expect(await ok("query", "endpoints:get", { endpointId }, shard)).toMatchObject({
      planId: "pro",
      planStartedAt: 1_700_000_000_000,
      maxConcurrency: 30,
      headroomSlots: 2,
    });

    await ok("mutation", "endpoints:update", { endpointId, maxConcurrency: 6, costScale: 1.5 }, shard);
    expect(await ok("query", "endpoints:get", { endpointId }, shard)).toMatchObject({
      maxConcurrency: 6,
      headroomSlots: 1,
      costScale: 1.5,
    });

    await ok("mutation", "endpoints:update", { endpointId, planId: null, planStartedAt: null, headroomSlots: 2 }, shard);
    const cleared = await ok("query", "endpoints:get", { endpointId }, shard);
    expect(cleared).toMatchObject({ maxConcurrency: 6, headroomSlots: 2 });
    expect(cleared).not.toHaveProperty("planId");
    expect(cleared).not.toHaveProperty("planStartedAt");

    const renameClash = await rpc("mutation", "endpoints:update", { endpointId, name: "opendesign-go" }, shard);
    expect(renameClash.status).not.toBe(200);

    expect(await ok("mutation", "endpoints:remove", { endpointId }, shard)).toMatchObject({ removed: true });
    expect(await ok("query", "endpoints:get", { endpointId }, shard)).toBeNull();
  });

  it("links fallback endpoints without self links or cycles, and unlinks a removed fallback", async () => {
    const shard = "org:fallbacks";
    const a = await createEndpoint(shard, { name: "plan-a", provider: "opendesign", planId: "pro", secretRef: "OPENDESIGN_API_KEY" });
    const b = await createEndpoint(shard, { name: "plan-b", provider: "opendesign", planId: "go", secretRef: "OPENDESIGN_GO_API_KEY", fallbackEndpointId: a });
    expect(await ok("query", "endpoints:get", { endpointId: b }, shard)).toMatchObject({ fallbackEndpointId: a });

    expect((await rpc("mutation", "endpoints:update", { endpointId: a, fallbackEndpointId: a }, shard)).status).not.toBe(200);
    // b already falls back to a, so a → b would close a loop.
    expect((await rpc("mutation", "endpoints:update", { endpointId: a, fallbackEndpointId: b }, shard)).status).not.toBe(200);

    await ok("mutation", "endpoints:update", { endpointId: b, fallbackEndpointId: null }, shard);
    expect(await ok("query", "endpoints:get", { endpointId: b }, shard)).not.toHaveProperty("fallbackEndpointId");
    await ok("mutation", "endpoints:update", { endpointId: a, fallbackEndpointId: b }, shard);
    expect(await ok("query", "endpoints:get", { endpointId: a }, shard)).toMatchObject({ fallbackEndpointId: b });

    await ok("mutation", "endpoints:remove", { endpointId: b }, shard);
    expect(await ok("query", "endpoints:get", { endpointId: a }, shard)).not.toHaveProperty("fallbackEndpointId");

    await run("endpoints:markExhausted", { endpointId: a, until: Date.now() + HOUR }, shard);
    expect((await ok("query", "endpoints:get", { endpointId: a }, shard)).exhaustedUntil).toBeGreaterThan(Date.now());
    await ok("mutation", "endpoints:clearExhausted", { endpointId: a }, shard);
    expect(await ok("query", "endpoints:get", { endpointId: a }, shard)).not.toHaveProperty("exhaustedUntil");
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("llmPool priority lanes", () => {
  it("admits chat on a smaller endpoint while another endpoint is full", async () => {
    const shard = "org:cross-test";
    const provider = fakeProvider();
    const create = (name: string, maxConcurrency: number) => createEndpoint(shard, {
      name, provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency, headroomSlots: 1,
    });
    const review = await create("review", 5);
    const chat = await create("chat", 2);
    provider.hold();
    try {
      for (let i = 0; i < 4; i++) {
        await run("llm:schedule", { endpointId: review, stage: "review_part", request: request("r" + i) }, shard);
      }
      const item = await run("llm:schedule", { endpointId: chat, stage: "chat", request: request("question") }, shard);
      expect((await workStatus(shard, item.workId)).state).toBe("running");
    } finally {
      provider.open();
      await waitFor(() => poolStatus(shard), idle);
    }
  });


  it("recovers review slots gradually without taking chat headroom", () => {
    const endpoint = { maxConcurrency: 10, headroomSlots: 2, pressure: { slots: 6, at: 1000 } };
    expect(laneCapacity(endpoint, 30_999)).toEqual({ chat: 10, review: 6, background: 6 });
    expect(laneCapacity(endpoint, 31_000).review).toBe(7);
    expect(laneCapacity(endpoint, 61_000).review).toBe(8);
    expect(laneCapacity(endpoint, 900_000).review).toBe(8);
    expect(laneCapacity({ ...endpoint, maxConcurrency: 1 }, 1000).review).toBe(1);
  });

  it("admits only the endpoint capacity and reserves headroom for chat across actions", async () => {
    const shard = "org:lease-cap";
    const endpointId = await createEndpoint(shard, {
      name: "lease", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 2, headroomSlots: 1,
    });
    const take = (chat: boolean) => run("llm:acquireLease", { endpointId, chat, ttl: 60_000 }, shard);
    const first = await take(false);
    expect(first).toBeTruthy();
    expect(await take(false)).toBeNull();
    expect(await take(true)).toBeTruthy();
    expect(await take(true)).toBeNull();
    await run("llm:releaseLease", { id: first }, shard);
    expect(await take(false)).toBeTruthy();
  });

  describe("waiting for an endpoint slot", () => {
    /** Runs one call against an endpoint whose slots free up after `busyMs`; the provider answers after `answerMs`. */
    const attempt = (limits: { deadlineMs: number; admissionMs?: number }, busyMs: number, answerMs = 0) => {
      const started = Date.now();
      const ctx = { runMutation: async (_fn: unknown, args: Record<string, unknown>) => ("ttl" in args ? (Date.now() - started >= busyMs ? "lease" : null) : null) };
      const fetch = async () => {
        await new Promise((resolve) => setTimeout(resolve, answerMs));
        return sseCompletion("ok");
      };
      return governedStream(ctx as never, "endpoint" as never, { endpoint: { provider: "opendesign", baseUrl: LLM_HOST }, fetch }, {
        model: "m", messages: [{ role: "user", content: "hi" }], reasoningMode: "none", ...limits,
      });
    };

    it("refuses the call of a canceled review before it reaches the provider", async () => {
      let sent = 0;
      const ctx = { runMutation: async (_fn: unknown, args: Record<string, unknown>) => (args.reviewId === "gone" ? "canceled" : "lease") };
      const options = { endpoint: { provider: "opendesign" as const, baseUrl: LLM_HOST }, fetch: async () => (sent++, sseCompletion("ok")) };
      const send = (reviewId: string) =>
        governedStream(ctx as never, "endpoint" as never, options, { model: "m", messages: [{ role: "user", content: "hi" }], reasoningMode: "none" }, false, reviewId as never);
      await expect(send("gone")).rejects.toMatchObject({ code: "review_canceled" });
      expect(sent).toBe(0);
      expect((await send("running")).text).toBe("ok");
    });

    it("counts against the deadline of a call without an admission time", async () => {
      await expect(attempt({ deadlineMs: 80 }, 400)).rejects.toMatchObject({ category: "timeout", message: expect.stringContaining("capacity wait") });
    });

    it("leaves the deadline whole when the call has its own admission time", async () => {
      const result = await attempt({ deadlineMs: 200, admissionMs: 5_000 }, 300);
      expect(result.text).toBe("ok");
      expect(result.queuedMs).toBeGreaterThanOrEqual(300);
      await expect(attempt({ deadlineMs: 50, admissionMs: 5_000 }, 0, 400)).rejects.toMatchObject({ message: expect.stringContaining("exceeded its 50ms") });
      const never = await attempt({ deadlineMs: 50, admissionMs: 120 }, 1_000).catch((e: unknown) => e);
      expect(never).toMatchObject({ message: expect.stringContaining("capacity wait") });
      expect((never as LlmError).queuedMs).toBeGreaterThanOrEqual(120);
    });
  });

  describe("the line of calls waiting for a slot", () => {
    const options = { endpoint: { provider: "opendesign" as const, baseUrl: LLM_HOST }, fetch: async () => sseCompletion("ok") };
    const send = (runMutation: (args: Record<string, unknown>) => unknown, endpointId: string, limits: Record<string, unknown> = { deadlineMs: 5_000 }) =>
      governedStream({ runMutation: async (_fn: unknown, args: Record<string, unknown>) => runMutation(args) } as never, endpointId as never, options, {
        model: "m", messages: [{ role: "user", content: "hi" }], reasoningMode: "none", ...limits,
      });

    it("asks the shard for the head only, and serves everyone", async () => {
      const started = Date.now();
      let asked = 0;
      let taken = 0;
      const shard = (args: Record<string, unknown>) => {
        if ("ttl" in args) {
          asked++;
          if (Date.now() - started < 1_500 || taken >= 4) return null;
          taken++;
          return `lease${asked}`;
        }
        if ("id" in args) taken--;
        return null;
      };
      const results = await Promise.all(Array.from({ length: 30 }, () => send(shard, "line-one", { deadlineMs: 15_000 })));
      expect(results.map((r) => r.text)).toEqual(Array(30).fill("ok"));
      // Every caller used to ask four times a second: about 200 questions in the first second and a half alone.
      expect(asked).toBeLessThan(130);
      expect(taken).toBe(0);
    });

    it("passes over a ticket whose invocation died, and takes it back in its place if it was only held up", () => {
      const line = new SlotLine();
      const first = line.join("e", 0);
      const second = line.join("e", 0);
      expect(line.place(second, 1_000)).toBe(1);
      expect(line.busy("e", STALE_TICKET_MS + 2_000)).toBe(false);
      expect(line.place(second, STALE_TICKET_MS + 1)).toBe(0);
      expect(line.place(first, STALE_TICKET_MS + 2)).toBe(0);
      expect(line.place(second, STALE_TICKET_MS + 3)).toBe(1);
      line.leave(first);
      line.leave(second);
      expect(line.busy("e", STALE_TICKET_MS + 3)).toBe(false);
    });

    it("waits out a shard that restarts, but not a disabled endpoint", async () => {
      let asked = 0;
      const restarting = (args: Record<string, unknown>) => {
        if (!("ttl" in args)) return null;
        if (++asked === 1) throw new Error("ValidationError: unknown field reviewId");
        return "lease";
      };
      expect((await send(restarting, "restarting")).text).toBe("ok");
      const disabled = send((args) => {
        if ("ttl" in args) throw new Error("ValidationError: Inactive LLM endpoint");
        return null;
      }, "disabled");
      await expect(disabled).rejects.toThrow("Inactive LLM endpoint");
    });
  });

  it("coalesces concurrent refusals and ignores isolated slow streams", async () => {
    const shard = "org:burst-pressure";
    const endpointId = await createEndpoint(shard, {
      name: "burst", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 10, headroomSlots: 2,
    });
    await run("llm:reportPressure", { endpointId, slow: true }, shard);
    expect((await poolStatus(shard, endpointId)).lanes.review).toBe(8);
    await Promise.all([false, false, false].map(slow => run("llm:reportPressure", { endpointId, slow }, shard)));
    expect((await poolStatus(shard, endpointId)).lanes).toEqual({ chat: 10, review: 6, background: 6 });
  });

  it("keeps headroom for chat: review bursts never take the reserved slots, chat jumps the queue", async () => {
    const shard = "org:lanes";
    const provider = fakeProvider();
    provider.hold();

    const endpointId = await createEndpoint(shard, {
      name: "lanes",
      provider: "opendesign",
      baseUrl: LLM_HOST,
      secretRef: "",
      maxConcurrency: 4,
      headroomSlots: 2,
    });

    // Four review parts: only maxConcurrency - headroomSlots = 2 run, the rest wait.
    const reviews = [];
    for (let i = 1; i <= 4; i++) {
      reviews.push(await run("llm:schedule", { endpointId, stage: "review_part", request: request(`review-${i}`) }, shard));
    }
    expect(reviews.map((r) => r.lane)).toEqual(["review", "review", "review", "review"]);
    expect(reviews.map((r) => r.priority)).toEqual([5, 5, 5, 5]);
    let status = await poolStatus(shard, endpointId);
    expect(status.lanes).toEqual({ chat: 4, review: 2, background: 2 });
    expect(status.priorities).toEqual({ CHAT: 10, REVIEW: 5, BACKGROUND: 1 });
    expect(status.stats).toMatchObject({ maxParallelism: 2, running: 2, pending: 2 });

    // A background job queues behind the reviews.
    const background = await run("llm:schedule", { endpointId, stage: "walkthrough", request: request("walkthrough-1") }, shard);
    expect(background).toMatchObject({ lane: "background", priority: 1, poolCap: 2 });

    // Chat takes a reserved slot immediately, even with the review lane saturated.
    const chat1 = await run("llm:schedule", { endpointId, stage: "chat", request: request("chat-1") }, shard);
    expect(chat1).toMatchObject({ lane: "chat", priority: 10, poolCap: 3 });
    expect((await workStatus(shard, chat1.workId)).state).toBe("running");

    const chat2 = await run("llm:schedule", { endpointId, stage: "thread_reply", request: request("chat-2") }, shard);
    expect(chat2).toMatchObject({ lane: "chat", poolCap: 4 });
    expect((await workStatus(shard, chat2.workId)).state).toBe("running");

    // Past the headroom, chat waits, but ahead of every queued review / background item.
    const chat3 = await run("llm:schedule", { endpointId, stage: "chat", request: request("chat-3") }, shard);
    expect(chat3.poolCap).toBe(4);
    expect(await workStatus(shard, chat3.workId)).toEqual({ state: "pending", position: 0 });
    expect((await workStatus(shard, reviews[2].workId)).position).toBeGreaterThanOrEqual(1);
    status = await poolStatus(shard);
    expect(status.stats).toMatchObject({ maxParallelism: 4, running: 4, pending: 4 });

    provider.open();
    status = await waitFor(() => poolStatus(shard), idle);
    expect(status.stats.totals).toMatchObject({ enqueued: 8, succeeded: 8, failed: 0 });
    // Every chat slot was given back: the governor is at the review ceiling again.
    expect(status.stats.maxParallelism).toBe(2);

    const order = provider.calls.map((c) => c.tag);
    expect(order).toHaveLength(8);
    expect(order.indexOf("chat-3")).toBeLessThan(order.indexOf("review-3"));
    expect(order.indexOf("chat-3")).toBeLessThan(order.indexOf("review-4"));
    expect(order.indexOf("review-4")).toBeLessThan(order.indexOf("walkthrough-1"));
    // Keyless endpoint: no Authorization header was invented.
    expect(provider.calls.every((c) => c.authorization === null)).toBe(true);

    const finished = await workStatus(shard, chat3.workId);
    expect(finished.state).toBe("finished");
    expect(finished.result.kind).toBe("success");
    expect(finished.result.returnValue).toMatchObject({ kind: "completed", text: "ok:chat-3", finishReason: "stop" });

    const [summary] = await ok("query", "usage:summaryByEndpoint", { endpointId }, shard);
    expect(summary.fiveHour.calls).toBe(8);
  });

  it("requeues concurrency refusals after the reported reset without counting a failure", async () => {
    const shard = "org:refusals";
    const provider = fakeProvider((tag, nth) => {
      if (tag === "refused" && nth === 1) {
        return new Response(
          JSON.stringify({ error: { type: "tier_limit_exceeded", message: "Too many concurrent requests", retry_after_ms: 40 } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      if (tag === "malformed") {
        return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "bad schema" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return sseCompletion(`ok:${tag}`);
    });

    const endpointId = await createEndpoint(shard, {
      name: "refusals",
      provider: "opendesign",
      baseUrl: LLM_HOST,
      secretRef: "",
      maxConcurrency: 5,
      headroomSlots: 1,
    });

    const refused = await run("llm:schedule", { endpointId, stage: "review_part", request: request("refused") }, shard);
    const malformed = await run("llm:schedule", { endpointId, stage: "critique", request: request("malformed") }, shard);
    const status = await waitFor(
      () => poolStatus(shard),
      (s) => idle(s) && provider.calls.filter((c) => c.tag === "refused").length === 2,
    );

    expect((await poolStatus(shard, endpointId)).lanes).toEqual({ chat: 5, review: 3, background: 3 });
    expect(status.stats.maxParallelism).toBe(3);
    // The refusal freed its slot as a successful "requeued" attempt; the retry is a fresh item.
    const first = await workStatus(shard, refused.workId);
    expect(first.result.kind).toBe("success");
    expect(first.result.returnValue).toMatchObject({ kind: "requeued", reason: "concurrency_limit", attempt: 1 });
    expect(first.result.returnValue.retryAfterMs).toBeGreaterThanOrEqual(40);
    expect(first.result.returnValue.retryAfterMs).toBeLessThanOrEqual(44);

    // A real bad request fails once and is never retried.
    const bad = await workStatus(shard, malformed.workId);
    expect(bad.result.kind).toBe("failed");
    expect(bad.result.error).toMatch(/^\[bad_request\]/);
    expect(provider.calls.filter((c) => c.tag === "malformed")).toHaveLength(1);

    expect(status.stats.totals).toMatchObject({ enqueued: 3, succeeded: 2, failed: 1, retries: 0 });

    const [summary] = await ok("query", "usage:summaryByEndpoint", { endpointId }, shard);
    expect(summary.fiveHour.calls).toBe(1);
  });

  it("moves a call to the fallback endpoint when the plan's quota is spent, and marks the spent endpoint", async () => {
    const shard = "org:quota";
    const provider = fakeProvider();
    provider.spy.mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      const tag = body.messages[body.messages.length - 1]!.content;
      provider.calls.push({ tag, url, authorization: null });
      if (url.startsWith(`${LLM_HOST}/spent`)) {
        return new Response(JSON.stringify({ error: { type: "insufficient_quota", message: "5-hour usage limit reached" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      return sseCompletion(`ok:${tag}`);
    });
    const spare = await createEndpoint(shard, { name: "spare", provider: "opendesign", baseUrl: `${LLM_HOST}/spare`, secretRef: "", maxConcurrency: 2, headroomSlots: 1 });
    const spent = await createEndpoint(shard, {
      name: "spent",
      provider: "opendesign",
      baseUrl: `${LLM_HOST}/spent`,
      secretRef: "",
      maxConcurrency: 8,
      headroomSlots: 2,
      fallbackEndpointId: spare,
    });

    const first = await run("llm:schedule", { endpointId: spent, stage: "chat", request: request("hello") }, shard);
    await waitFor(() => poolStatus(shard), (s) => idle(s) && provider.calls.some((c) => c.url.startsWith(`${LLM_HOST}/spare`)));
    expect((await workStatus(shard, first.workId)).result.returnValue).toMatchObject({ kind: "requeued", reason: "quota_exhausted" });
    expect((await ok("query", "endpoints:get", { endpointId: spent }, shard)).exhaustedUntil).toBeGreaterThan(Date.now());

    // While the mark holds, calls for the spent endpoint go straight to the fallback.
    const before = provider.calls.length;
    const again = await run("llm:schedule", { endpointId: spent, stage: "chat", request: request("again") }, shard);
    expect(again.poolCap).toBe(2);
    await waitFor(() => poolStatus(shard), (s) => idle(s) && provider.calls.length > before);
    expect(provider.calls.slice(before).map((c) => c.url.startsWith(`${LLM_HOST}/spare`))).toEqual([true]);
  });

  it("skips previously spent endpoints across requeues even after a quota reset", async () => {
    const shard = "org:quota-reset";
    const create = (name: string, fallbackEndpointId?: string) => createEndpoint(shard, {
      name, provider: "opendesign", baseUrl: `${LLM_HOST}/${name}`, secretRef: "",
      ...(fallbackEndpointId ? { fallbackEndpointId } : {}),
    });
    const c = await create("third");
    const b = await create("second", c);
    const a = await create("first", b);
    const provider = fakeProvider(async (_, nth) => {
      // Reset A while B is in flight, without relying on wall-clock timing.
      if (nth === 2) await ok("mutation", "endpoints:clearExhausted", { endpointId: a }, shard);
      if (nth <= 2) return new Response("insufficient_quota", { status: 402 });
      return sseCompletion("ok");
    });
    const args = { endpointId: a, stage: "rule_extraction", request: request("draft") };
    await run("llm:schedule", args, shard);
    await waitFor(() => poolStatus(shard), s => idle(s) && provider.calls.length >= 3);
    expect(provider.calls.map(call => new URL(call.url).pathname.split("/")[2])).toEqual(["first", "second", "third"]);

    await run("llm:schedule", args, shard);
    await waitFor(() => poolStatus(shard), s => idle(s) && provider.calls.length >= 4);
    expect(provider.calls[3]!.url).toContain("/first/");
  });

  it("fails fast with a masked message when the endpoint's secret is not configured", async () => {
    const shard = "org:missing-secret";
    const provider = fakeProvider();
    const endpointId = await createEndpoint(shard, {
      name: "unbound",
      provider: "opendesign",
      baseUrl: LLM_HOST,
      secretRef: "PRUNAE_TEST_UNBOUND_API_KEY",
      maxConcurrency: 2,
    });
    const scheduled = await run("llm:schedule", { endpointId, stage: "chat", request: request("hello") }, shard);
    await waitFor(() => poolStatus(shard), idle);
    const result = (await workStatus(shard, scheduled.workId)).result;
    expect(result.kind).toBe("failed");
    expect(result.error).toMatch(/^\[auth_error\]/);
    expect(result.error).not.toContain("PRUNAE_TEST_UNBOUND_API_KEY");
    expect(provider.calls).toHaveLength(0);
    // The chat slot was handed back.
    expect((await poolStatus(shard)).stats.maxParallelism).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("usage ledger", () => {
  let now: number;
  beforeEach(() => {
    now = Math.floor(Date.now() / 1000) * 1000;
  });

  it("records completed calls with cost estimates and rolls them up onto the review", async () => {
    const shard = "org:usage-calls";
    fakeProvider();
    const endpointId = await createEndpoint(shard, {
      name: "metered",
      provider: "opendesign",
      baseUrl: LLM_HOST,
      secretRef: "",
      maxConcurrency: 4,
      costScale: 2,
    });
    const repoId = await ok(
      "mutation",
      "repos:upsert",
      { githubRepoId: 77, owner: "freecorps", name: "prunae", defaultBranch: "main", enabled: true, autoReview: true },
      shard,
    );
    const { reviewId } = await ok(
      "mutation",
      "reviews:enqueue",
      {
        repoId,
        prNumber: 15,
        prTitle: "feat: workpool governor",
        prAuthor: "hhs0001",
        baseSha: "base0001",
        headSha: "head0001",
        trigger: "manual",
      },
      shard,
    );

    await run("llm:schedule", { endpointId, reviewId, stage: "review_part", request: request("part-1") }, shard);
    await run("llm:schedule", { endpointId, reviewId, stage: "critique", request: request("critique-1") }, shard);
    await run(
      "llm:schedule",
      {
        endpointId,
        reviewId,
        stage: "review_part",
        request: request("part-2", "glm-5"),
        pricing: { inputUsdPerMillion: 2, cachedInputUsdPerMillion: 0.5, outputUsdPerMillion: 8 },
      },
      shard,
    );
    await waitFor(() => poolStatus(shard), (s) => idle(s) && s.stats.totals.succeeded === 3);

    // Preset pricing for deepseek-v4.1-flash: (600·0.3 + 400·0.006 + 200·1.2) / 1e6 = 0.0004224 USD; credits ×0.5; costScale ×2.
    const presetPrice = ((600 * 0.3 + 400 * 0.006 + 200 * 1.2) / 1_000_000) * 2;
    // Explicit pricing: (600·2 + 400·0.5 + 200·8) / 1e6 = 0.003 USD; the SSE stream reports the model it ran.
    const explicit = 0.003 * 2;

    const breakdown = await ok("query", "usage:byReview", { reviewId }, shard);
    const { reviewId: other } = await ok("mutation", "reviews:enqueue", {
      repoId, prNumber: 16, prTitle: "Other", prAuthor: "dev", baseSha: "base0002", headSha: "head0002", trigger: "manual",
    }, shard);
    await run("usage:record", {
      reviewId: other, stage: "chat", model: "m", inputTokens: 200, cachedInputTokens: 0, outputTokens: 10,
      reasoningTokens: 0, estimatedUsd: 1, estimatedPlanCredits: 2, durationMs: 30, createdAt: now - DAY,
    }, shard);
    const second = await ok("query", "usage:byReview", { reviewId: other }, shard);
    const batch = await ok("query", "usage:byReviews", { reviewIds: [other, reviewId, reviewId] }, shard);
    expect(batch).toEqual([{ reviewId: other, stages: second.stages }, { reviewId, stages: breakdown.stages }]);
    expect(breakdown.totals).toMatchObject({
      calls: 3,
      inputTokens: 3000,
      cachedInputTokens: 1200,
      outputTokens: 600,
      reasoningTokens: 150,
    });
    expect(breakdown.totals.estimatedUsd).toBeCloseTo(presetPrice * 2 + explicit, 10);
    expect(breakdown.totals.estimatedPlanCredits).toBeCloseTo(presetPrice * 0.5 * 2 + explicit * 0.5, 10);
    const stages = Object.fromEntries(breakdown.stages.map((s: any) => [s.stage, s]));
    expect(stages.review_part).toMatchObject({ calls: 2, inputTokens: 2000, models: ["deepseek-v4.1-flash"] });
    expect(stages.critique).toMatchObject({ calls: 1, outputTokens: 200 });
    expect(stages.critique.estimatedUsd).toBeCloseTo(presetPrice, 10);

    const { review } = await ok("query", "reviews:get", { reviewId }, shard);
    expect(review).toMatchObject({
      totalInputTokens: 3000,
      totalCachedTokens: 1200,
      totalOutputTokens: 600,
      totalReasoningTokens: 150,
    });
    expect(review.estimatedUsd).toBeCloseTo(breakdown.totals.estimatedUsd, 10);
    expect(review.estimatedPlanCredits).toBeCloseTo(breakdown.totals.estimatedPlanCredits, 10);
  });

  it("records every attempt the provider cut off mid-stream, once each", async () => {
    const shard = "org:usage-cut";
    const cut = () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "x".repeat(4_000) } }] })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    const provider = fakeProvider((_tag, nth) => nth === 1 ? cut() : sseCompletion("ok"));
    const endpointId = await createEndpoint(shard, { name: "cut", provider: "opendesign", baseUrl: LLM_HOST, secretRef: "", maxConcurrency: 2 });
    await run("llm:schedule", {
      endpointId, stage: "rule_extraction", request: request("cut"), pricing: { inputUsdPerMillion: 0, cachedInputUsdPerMillion: 0, outputUsdPerMillion: 10 },
    }, shard);
    await waitFor(() => poolStatus(shard), (s) => idle(s) && provider.calls.length === 2);
    const [{ fiveHour }] = await ok("query", "usage:summaryByEndpoint", { endpointId }, shard);
    // The estimate of the cut attempt (4,000 characters) and the report of the one that finished, at the caller's price.
    expect(fiveHour).toMatchObject({ calls: 2, outputTokens: 1_000 + 200 });
    expect(fiveHour.estimatedUsd).toBeCloseTo(0.012, 10);
  });

  it("computes rolling 5h and plan-aligned 7d windows per endpoint", async () => {
    const shard = "org:usage-windows";
    // Plan started 9 days ago: the current weekly cycle began 2 days ago.
    const aligned = await createEndpoint(shard, {
      name: "aligned",
      provider: "opendesign",
      planId: "plus",
      planStartedAt: now - 9 * DAY,
      secretRef: "OPENDESIGN_API_KEY",
    });
    const rolling = await createEndpoint(shard, { name: "rolling", provider: "openai", secretRef: "OPENAI_API_KEY" });

    const row = (endpointId: string, ageMs: number, tokens: number, stage = "review_part") => ({
      endpointId,
      stage,
      model: "deepseek-v4.1-flash",
      inputTokens: tokens,
      cachedInputTokens: 0,
      outputTokens: tokens / 10,
      reasoningTokens: 0,
      estimatedUsd: tokens / 1000,
      estimatedPlanCredits: tokens / 2000,
      durationMs: 100,
      createdAt: now - ageMs,
    });
    for (const endpointId of [aligned, rolling]) {
      await run("usage:record", row(endpointId, 1 * HOUR, 1000), shard); // 5h, 7d
      await run("usage:record", row(endpointId, 6 * HOUR, 2000, "critique"), shard); // 7d only
      await run("usage:record", row(endpointId, 3 * DAY, 4000, "walkthrough"), shard); // rolling 7d only
      await run("usage:record", row(endpointId, 8 * DAY, 8000, "backtest"), shard); // outside both
    }

    const summaries = await ok("query", "usage:summaryByEndpoint", { now }, shard);
    const byName = Object.fromEntries(summaries.map((s: any) => [s.name, s]));

    expect(byName.aligned.fiveHour).toMatchObject({ start: now - 5 * HOUR, end: now, calls: 1, inputTokens: 1000 });
    expect(byName.aligned.sevenDay).toMatchObject({
      aligned: true,
      start: now - 2 * DAY,
      end: now + 5 * DAY,
      calls: 2,
      inputTokens: 3000,
      outputTokens: 300,
    });
    expect(byName.aligned.sevenDay.estimatedUsd).toBeCloseTo(3, 10);
    expect(byName.aligned.sevenDay.estimatedPlanCredits).toBeCloseTo(1.5, 10);

    expect(byName.rolling.fiveHour).toMatchObject({ calls: 1, inputTokens: 1000 });
    expect(byName.rolling.sevenDay).toMatchObject({
      aligned: false,
      start: now - 7 * DAY,
      end: now,
      calls: 3,
      inputTokens: 7000,
    });

    const [only] = await ok("query", "usage:summaryByEndpoint", { endpointId: rolling, now }, shard);
    expect(only.endpointId).toBe(rolling);
  });
});
