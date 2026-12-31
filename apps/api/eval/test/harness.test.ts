import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { LlmRequest, LlmResult } from "../../src/llm/client.ts";
import { getReviewRuntime } from "../../src/review/runtime.ts";
import { callCost, describeEndpoint, endpointFromEnv, scrub, type EvalEndpoint } from "../lib/endpoint.ts";
import { loadFixtures } from "../lib/io.ts";
import { BudgetExhaustedError, CacheMissError, DiskCache, Semaphore, createCompleter, invalidToolArgCount, requestKey } from "../lib/llm.ts";
import { pairedReport } from "../lib/paired.ts";
import { compareRuns } from "../lib/report.ts";
import { runEval, scoreRunDir, selectFixtures, type RunMeta, type RunScore } from "../lib/run.ts";
import { oracleStub } from "../lib/stub.ts";

const tmp = mkdtempSync(join(tmpdir(), "prunae-eval-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const KEY = "sk-test-0123456789abcdef";
const endpoint: EvalEndpoint = endpointFromEnv({ PRUNAE_EVAL_API_KEY: KEY, PRUNAE_EVAL_MODEL: "deepseek-v4.1-flash-eco" });

const request = (over: Partial<LlmRequest> = {}): LlmRequest => ({
  model: "deepseek-v4.1-flash-eco",
  messages: [{ role: "user", content: "hi" }],
  reasoningMode: "none",
  ...over,
});

const reply = (text: string, over: Partial<LlmResult> = {}): LlmResult => ({
  text,
  reasoning: "",
  toolCalls: [],
  usage: { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
  finishReason: "stop",
  hedged: false,
  winner: "primary",
  attempts: 1,
  latencyMs: 42,
  firstEventMs: 1,
  provider: "opendesign",
  protocol: "openai-chat",
  ...over,
});

describe("endpoint", () => {
  it("defaults to OpenDesign, non-thinking review and thinking verification", () => {
    expect(endpoint.config.provider).toBe("opendesign");
    expect(endpoint.model).toBe("deepseek-v4.1-flash-eco");
    expect(endpoint.reviewReasoning).toBe("none");
    expect(endpoint.verifyReasoning).toBe("high");
    expect(endpointFromEnv({ PRUNAE_EVAL_API_KEY: "k", PRUNAE_EVAL_BASE_URL: "https://llm.example/v1" }).config.provider).toBe("openai-compatible");
    expect(() => endpointFromEnv({})).toThrow(/PRUNAE_EVAL_API_KEY/);
    expect(() => endpointFromEnv({ PRUNAE_EVAL_API_KEY: "k", PRUNAE_EVAL_REVIEW_REASONING: "max" })).toThrow(/REVIEW_REASONING/);
  });

  it("runs the verifier on its own model only when PRUNAE_EVAL_VERIFY_MODEL names one", () => {
    expect(endpoint.verifyModel).toBe("deepseek-v4.1-flash-eco");
    expect(describeEndpoint(endpoint)).not.toContain("verifyModel=");
    const split = endpointFromEnv({ PRUNAE_EVAL_API_KEY: KEY, PRUNAE_EVAL_MODEL: "deepseek-v4.1-flash-eco", PRUNAE_EVAL_VERIFY_MODEL: " minimax-m4 " });
    expect(split.verifyModel).toBe("minimax-m4");
    expect(describeEndpoint(split)).toContain("verifyModel=minimax-m4");
    expect(endpointFromEnv({ PRUNAE_EVAL_API_KEY: KEY, PRUNAE_EVAL_MODEL: "m", PRUNAE_EVAL_VERIFY_MODEL: "  " }).verifyModel).toBe("m");
  });

  it("never prints or keeps the key", () => {
    expect(describeEndpoint(endpoint)).not.toContain(KEY);
    expect(scrub(`failed with ${KEY}`, endpoint)).toBe("failed with [redacted]");
  });

  it("prices calls with the preset rate card and plan multiplier", () => {
    const cost = callCost("opendesign", "deepseek-v4.1-flash-eco", { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 1_000_000, reasoningTokens: 0 });
    expect(cost.usd).toBeCloseTo(1.5);
    expect(cost.planCredits).toBeCloseTo(1.5 * 0.27);
  });
});

describe("cached completer", () => {
  it("keys requests without transport timing, and by salt", () => {
    const id = { provider: "p", baseUrl: "u" };
    expect(requestKey(id, "", request({ deadlineMs: 1, idleTimeoutMs: 2, hedgeAfterMs: 3 }))).toBe(requestKey(id, "", request()));
    expect(requestKey(id, "r1", request())).not.toBe(requestKey(id, "", request()));
    expect(requestKey(id, "", request({ temperature: 0 }))).not.toBe(requestKey(id, "", request()));
  });

  it("serves repeats from disk with the original usage, and records stages", async () => {
    const cache = new DiskCache<LlmResult>(join(tmp, "cache-a"));
    let live = 0;
    const stub = async () => (live++, reply("yes"));
    const first = createCompleter({ endpoint, cache, salt: "", semaphore: new Semaphore(1), stub });
    await first.complete(request(), { stage: "review_part", label: "t1" });
    const second = createCompleter({ endpoint, cache, salt: "", semaphore: new Semaphore(1), cacheOnly: true });
    const again = await second.complete(request({ deadlineMs: 5 }), { stage: "review_part", label: "t1" });
    expect(again.text).toBe("yes");
    expect(live).toBe(1);
    const original = callCost("opendesign", "deepseek-v4.1-flash-eco", reply("yes").usage);
    expect(second.calls[0]).toMatchObject({ cached: true, stage: "review_part", latencyMs: 42, usd: original.usd });
    await expect(second.complete(request({ temperature: 1 }))).rejects.toThrow(CacheMissError);
  });

  it("stops spending past the per-fixture caps and records errors scrubbed", async () => {
    const capped = createCompleter({ endpoint, cache: null, salt: "", semaphore: new Semaphore(1), stub: async () => reply("x"), maxCalls: 1 });
    await capped.complete(request());
    await expect(capped.complete(request())).rejects.toThrow(BudgetExhaustedError);
    const failing = createCompleter({ endpoint, cache: null, salt: "", semaphore: new Semaphore(1), stub: async () => { throw new Error(`bad key ${KEY}`); } });
    await expect(failing.complete(request())).rejects.toThrow();
    expect(failing.calls[0]?.error).toContain("[redacted]");
    expect(failing.calls[0]?.error).not.toContain(KEY);
  });

  it("counts tool calls whose arguments are not JSON", () => {
    expect(invalidToolArgCount({ toolCalls: [{ id: "1", name: "a", arguments: '{"x": "say "hi""}' }, { id: "2", name: "b", arguments: "{}" }, { id: "3", name: "c", arguments: "" }] })).toBe(1);
  });
});

describe("end-to-end with the offline oracle", () => {
  const fixtures = loadFixtures().filter((f) => ["brigade#206", "prunae#38", "freecorpsNFE#806"].includes(f.id));

  it("runs no fixture, never all of them, with a limit of 0", () => {
    expect(selectFixtures(fixtures, undefined, 0)).toEqual([]);
    expect(selectFixtures(fixtures, undefined, 2)).toHaveLength(2);
    expect(selectFixtures(fixtures)).toHaveLength(3);
  });

  it("replays fixtures through the staged pipeline, scores, reports, re-scores and compares", async () => {
    expect(fixtures).toHaveLength(3);
    const stub = oracleStub(fixtures);
    const resultsDir = join(tmp, "results");
    const dir = await runEval({ endpoint, fixtures, stub, resultsDir, repeat: 2, label: "oracle" });
    expect(getReviewRuntime().now).toBeUndefined();
    const score = JSON.parse(readFileSync(join(dir, "score.json"), "utf8")) as RunScore;
    expect(score.repeats).toHaveLength(2);
    const r0 = score.repeats[0]!;
    expect(r0.failed).toBe(0);
    expect(r0.recall.rate).toBe(1);
    expect(r0.mustNotPost.hit).toBe(0);
    expect(r0.extras).toBeGreaterThan(0);
    expect(r0.stages.callsByStage.review_part).toBeGreaterThan(0);
    expect(score.variance.recall.stdev).toBe(0);
    expect(score.judgeCost.calls).toBeGreaterThan(0);
    const report = readFileSync(join(dir, "report.md"), "utf8");
    expect(report).toContain("mustFind recall");
    expect(report).toContain("Variance across repeats");
    expect(report).not.toContain(KEY);
    expect(readFileSync(join(dir, "run.json"), "utf8")).not.toContain(KEY);

    // Proximity-only re-scoring needs no endpoint and keeps the run's replays.
    const loose = await scoreRunDir(dir, { endpoint: null, judge: "proximity", tolerance: 50 });
    expect(loose.repeats[0]!.extras).toBeLessThanOrEqual(r0.extras);
    expect(existsSync(join(dir, "outputs"))).toBe(true);
    const comparison = compareRuns(dir, dir);
    expect(comparison).toContain("mustFind no longer found (0)");
    expect(comparison).toContain("Paired analysis (3 PRs x 2 repeats)");
    expect(comparison).toContain("Operational recall A 100.0%, B 100.0%");
    expect(comparison).toContain("insufficient support");
    const meta = JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) as RunMeta;
    const failed = { ...loose, fixtures: loose.fixtures.map(s => s.repeat === 1 ? { ...s, status: "failed" as const } : s) };
    expect(pairedReport(meta, meta, loose, failed)).toContain("Operational recall A 100.0%, B 50.0%");
    expect(pairedReport(meta, meta, score, loose)).toContain("different scoring settings");
    expect(pairedReport(meta, { ...meta, fixtureHashes: {} }, loose, loose)).toContain("identical snapshots");
    expect(pairedReport(meta, meta, loose, { ...loose, fixtures: loose.fixtures.slice(1) })).toContain("Missing or duplicate");
    const silent = { ...loose, fixtures: loose.fixtures.map(s => ({ ...s, labels: s.labels.map(l => ({ ...l, hit: false })) })) };
    expect(pairedReport(meta, meta, silent, silent)).toContain("matched labels only A n/a, B n/a");
  });
});
