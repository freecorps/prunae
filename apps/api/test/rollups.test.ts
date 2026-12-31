// Dashboard read models (`ember/rollups.ts`): exact windows, the upgrade of a shard that already has a large ledger,
// and what a recorded LLM call makes subscribers re-run.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { DoSqlDriver } from "@freecorps/ember-runtime";
import { createEngine, defineSchema, defineTable, type Engine } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import * as digests from "../ember/digests.ts";
import * as overview from "../ember/overview.ts";
import * as reviews from "../ember/reviews.ts";
import * as rollups from "../ember/rollups.ts";
import schema from "../ember/schema.ts";
import triggers from "../ember/triggers.ts";
import * as usage from "../ember/usage.ts";
import * as testSeed from "./seed.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Ember's default `documentsRead`: what the whole-ledger scans ran into. */
const DOCUMENT_LIMIT = 16_384;

const call = {
  stage: "review_part", model: "m", inputTokens: 10, cachedInputTokens: 4, outputTokens: 1, reasoningTokens: 0, estimatedUsd: 0.25,
  estimatedPlanCredits: 0.5, durationMs: 1,
};

// ---------------------------------------------------------------------------------------------------------------
// One shard's engine, driven step by step
// ---------------------------------------------------------------------------------------------------------------

/** The two rolled-up tables as deployed before the rollups. */
const oldSchema = defineSchema({
  tables: {
    repositories: schema.tables.repositories,
    llmEndpoints: schema.tables.llmEndpoints,
    findings: schema.tables.findings,
    learnedRules: schema.tables.learnedRules,
    backtestFixtures: schema.tables.backtestFixtures,
    reviews: defineTable(schema.tables.reviews.validator.omit("startedDay"))
      .index("by_repo_pr", ["repoId", "prNumber"])
      .index("by_repo_sha", ["repoId", "headSha"])
      .index("by_merge", ["repoId", "mergeCommitSha"])
      .index("by_correction", ["correctionPending"])
      .index("by_status", ["status"])
      .index("by_started", ["startedAt"]),
    usageLedger: defineTable(schema.tables.usageLedger.validator.omit("hour"))
      .index("by_endpoint_time", ["endpointId", "createdAt"])
      .index("by_review", ["reviewId"]),
  },
});

const ctx = { identity: null };

interface Shard {
  engine: Engine;
  run: (fn: string, args?: object) => any;
  read: (fn: string, args?: object) => { value: any; rows: number; documents: number; readSet: any };
  /** Runs the oldest scheduled job. False when none is due. */
  step: () => boolean;
}

function open(state: DurableObjectState, clock: () => number, before = false): Shard {
  const engine = createEngine({
    schema: before ? oldSchema : schema,
    functions: before ? { testSeed } : { digests, overview, reviews, rollups, testSeed, usage },
    driver: new DoSqlDriver(state.storage),
    now: clock,
    ...(before ? {} : { triggers }),
  });
  const jobs: { fn: string; args: unknown }[] = [];
  const mutate = (fn: string, args: unknown = {}) => {
    const result = engine.runMutation(fn, args, ctx as never);
    jobs.push(...(result.scheduled as unknown as typeof jobs));
    return result.value;
  };
  return {
    engine,
    run: mutate,
    read: (fn, args = {}) => {
      const { value, usage: used, readSet } = engine.runQuery(fn, args, ctx as never);
      return { value, rows: used!.rowsRead, documents: used!.documentsRead, readSet };
    },
    step: () => {
      const job = jobs.shift();
      if (job) mutate(job.fn, job.args);
      return job !== undefined;
    },
  };
}

const scratch = <T>(name: string, test: (state: DurableObjectState) => T): Promise<T> =>
  runInDurableObject(env.SCRATCH.get(env.SCRATCH.idFromName(name)), (_, state) => test(state)) as Promise<T>;

/** The rollup must say what the ledger says, hour by hour. */
function expectConsistent(shard: Shard) {
  const { ledger, rollup } = shard.read("testSeed:audit").value;
  expect(rollup).toEqual(ledger);
}

const NOW = Date.UTC(2026, 11, 16, 12, 20);

describe("upgrading a shard with a large ledger", () => {
  it.each([false, true])("restarts a legacy ledger job even with an existing migration marker (%s)", (withMarker) =>
    scratch("legacy-cursor-" + withMarker, (state) => {
      let now = NOW;
      const shard = open(state, () => now);
      shard.engine.migrate();
      const repoId = shard.run("testSeed:repository", { name: "app" });
      const reviewId = shard.run("testSeed:review", { repoId, startedAt: NOW, usd: 0, posted: 2 });
      if (withMarker) {
        shard.run("testSeed:restartBackfill");
        shard.run("rollups:backfill");
        expect(shard.step()).toBe(true);
        expect(shard.read("testSeed:pulseState", { reviewId }).value.migration.version).toBe(2);
      }
      shard.run("testSeed:legacyLedgerJob", { reviewId });
      const read = () => shard.read("testSeed:pulseState", { reviewId }).value;
      // Simulate a lost scheduled step. The next call should revive the legacy job.
      now += HOUR;
      const endpointId = shard.run("testSeed:endpoint", { name: "main" });
      shard.run("usage:record", { ...call, endpointId });
      expect(shard.step()).toBe(true);
      expect(read().job).toMatchObject({ table: "reviews", cursor: null, pulseVersion: 2 });
      expect(shard.step()).toBe(true);
      const migrated = read();
      expect(migrated).toMatchObject({
        job: null, migration: { version: 2 },
        counts: { version: 2, posted: 2, accepted: 0, rejected: 0, fixed: 0 },
      });
      shard.run("rollups:backfill");
      expect(read()).toEqual(migrated);
    }));

  it("backfills by itself, exactly once per row, while calls keep arriving", () =>
    scratch("upgrade", (state) => {
      let now = NOW;
      const old = open(state, () => now, true);
      old.engine.migrate();
      const endpointId = old.run("testSeed:endpoint", { name: "main" });
      const repoId = old.run("testSeed:repository", { name: "app" });
      // 18,000 calls in the 7 days before NOW: more than one query may read.
      const stepMs = Math.floor((7 * DAY - HOUR) / 18_000);
      for (let i = 0; i < 18; i++) {
        old.run("testSeed:oldLedger", { endpointId, from: NOW - 7 * DAY + HOUR + i * 1000 * stepMs, stepMs, count: 1000 });
      }
      for (let i = 0; i < 150; i++) old.run("testSeed:review", { repoId, startedAt: NOW - i * 2 * HOUR, usd: 1, posted: 2 });
      const inFlight = old.run("testSeed:review", { repoId, startedAt: NOW - HOUR / 2, usd: 3, posted: 0, active: true });

      const shard = open(state, () => now);
      expect(shard.engine.migrate().staged.map((s) => `${s.table}.${s.index}`).sort()).toEqual(["reviews.by_repo_started", "reviews.cost_by_day", "usageLedger.by_hour"]);

      // Before anything runs: bounded answers that say they are incomplete.
      const summary = () => shard.read("usage:summaryByEndpoint");
      expect(summary().value[0]).toMatchObject({ partial: true, sevenDay: { calls: 8_000 } });
      expect(summary().documents).toBeLessThan(DOCUMENT_LIMIT);
      expect(shard.read("overview:pulse").value).toMatchObject({ spendPartial: true, current: { reviews: 86, posted: 170 } });
      expect(shard.read("overview:repositoryCosts").value).toEqual({ [repoId]: 153 });

      // The first recorded call starts it. Live and backdated calls land between steps, as do Ember's own build steps.
      let calls = 18_000;
      const record = (createdAt?: number) => {
        shard.run("usage:record", { ...call, endpointId, reviewId: inFlight, ...(createdAt === undefined ? {} : { createdAt }) });
        calls++;
      };
      record();
      let steps = 0;
      while (shard.step()) {
        steps++;
        now += 500;
        if (steps % 3 === 0) shard.engine.backfillStep(500);
        if (steps % 5 === 0) record();
        if (steps % 7 === 0) record(NOW - 3 * DAY - steps * 1000);
        if (steps % 20 === 0) expect(summary().documents).toBeLessThan(DOCUMENT_LIMIT);
        expect(steps).toBeLessThan(1000);
      }

      const audit = shard.read("testSeed:audit").value;
      expect(audit).toMatchObject({ unstamped: 0, running: false });
      expectConsistent(shard);
      const after = summary();
      expect(after.value[0]).not.toHaveProperty("partial");
      expect(after.value[0].sevenDay.calls).toBe(calls);
      expect(after.value[0].sevenDay.estimatedUsd).toBeCloseTo(calls * 0.25, 6);
      const pulse = shard.read("overview:pulse");
      expect(pulse.value).not.toHaveProperty("spendPartial");
      // The clock moved on: the review started exactly 7 days before NOW is out.
      expect(pulse.value.current).toMatchObject({ reviews: 85, posted: 168 });
      const costs = shard.read("overview:repositoryCosts");
      expect(costs.value).toEqual({ [repoId]: 153 });
      for (const { rows } of [after, pulse, costs]) expect(rows).toBeLessThan(1_500);

      // Again from the start: every row is already in its group.
      shard.run("testSeed:restartBackfill");
      shard.run("rollups:backfill");
      while (shard.step()) steps++;
      expect(shard.read("testSeed:audit").value).toEqual(audit);
      expect(summary().value).toEqual(after.value);
    }), 60_000);

  it("lists a repository's reviews while Ember builds their index", () =>
    scratch("review-index", (state) => {
      const old = open(state, () => NOW, true);
      old.engine.migrate();
      const repoId = old.run("testSeed:repository", { name: "app" });
      for (let i = 0; i < 60; i++) old.run("testSeed:review", { repoId, startedAt: NOW - ((i * 7) % 60) * HOUR, usd: 0, posted: 0 });

      const shard = open(state, () => NOW);
      shard.engine.migrate();
      const list = () => shard.read("reviews:listByRepo", { repoId }).value.map((r: { startedAt: number }) => r.startedAt);
      expect(list()).toHaveLength(50);
      while (!shard.engine.backfillStep(500).done);
      expect(list()).toEqual(Array.from({ length: 50 }, (_, i) => NOW - i * HOUR));
    }));

  it("finishes when Ember builds the aggregates after the rows are stamped", () =>
    scratch("late-build", (state) => {
      let now = NOW;
      const old = open(state, () => now, true);
      old.engine.migrate();
      const endpointId = old.run("testSeed:endpoint", { name: "main" });
      old.run("testSeed:oldLedger", { endpointId, from: NOW - 2 * DAY, stepMs: 60_000, count: 600 });

      const shard = open(state, () => now);
      shard.engine.migrate();
      shard.run("usage:record", { ...call, endpointId });
      const waiting = shard.read("usage:summaryByEndpoint");
      // Small enough for the raw scan: complete, and not marked otherwise.
      expect(waiting.value[0].sevenDay.calls).toBe(601);
      expect(waiting.value[0]).not.toHaveProperty("partial");

      for (let i = 0; i < 10; i++) shard.step();
      while (!shard.engine.backfillStep(500).done);
      // The backfill's end is the write that re-runs subscribers holding the raw scan.
      const end = shard.engine.runMutation("rollups:backfill", {}, ctx as never);
      expect(shard.engine.matches(waiting.readSet, end.changes)).toBe(true);
      expect(shard.read("testSeed:audit").value).toMatchObject({ unstamped: 0, running: false });
      expectConsistent(shard);
      expect(shard.read("usage:summaryByEndpoint").value[0].sevenDay.calls).toBe(601);
      now += 1;
    }));
});

describe("windows", () => {
  it("cuts the 5-hour and plan-aligned 7-day windows to the millisecond", () =>
    scratch("edges", (state) => {
      const shard = open(state, () => NOW);
      shard.engine.migrate();
      const planStartedAt = NOW - 9 * DAY - 17 * 60_000 - 123;
      const cycle = planStartedAt + 7 * DAY;
      const aligned = shard.run("testSeed:endpoint", { name: "aligned", planStartedAt });
      const rolling = shard.run("testSeed:endpoint", { name: "rolling" });
      const at = [
        NOW + 1, NOW, NOW - 1, NOW - 21 * 60_000,
        NOW - 5 * HOUR + 1, NOW - 5 * HOUR, NOW - 5 * HOUR - 1, NOW - 5 * HOUR - 21 * 60_000,
        cycle + 1, cycle, cycle - 1, Math.floor(cycle / HOUR) * HOUR,
        NOW - 7 * DAY + 1, NOW - 7 * DAY, NOW - 7 * DAY - 1, NOW - 8 * DAY,
      ];
      // Backdated on insert, in no particular order.
      for (const endpointId of [aligned, rolling]) {
        for (const createdAt of [...at].reverse()) shard.run("usage:record", { ...call, endpointId, createdAt });
      }
      const count = (from: number) => at.filter((t) => t >= from && t <= NOW).length;

      const [a, r] = shard.read("usage:summaryByEndpoint").value;
      expect(a).toMatchObject({ fiveHour: { calls: 5, start: NOW - 5 * HOUR, end: NOW }, sevenDay: { aligned: true, start: cycle, calls: count(cycle) } });
      expect(r).toMatchObject({ fiveHour: { calls: 5 }, sevenDay: { aligned: false, start: NOW - 7 * DAY, calls: count(NOW - 7 * DAY) } });
      expect(r.sevenDay.estimatedUsd).toBeCloseTo(count(NOW - 7 * DAY) * 0.25, 10);
      expect(r.sevenDay.cachedInputTokens).toBe(count(NOW - 7 * DAY) * 4);
      expectConsistent(shard);
    }));

  it("cuts repository costs at both ends of the window", () =>
    scratch("costs", (state) => {
      const shard = open(state, () => NOW);
      shard.engine.migrate();
      const app = shard.run("testSeed:repository", { name: "app" });
      const web = shard.run("testSeed:repository", { name: "web" });
      const add = (repoId: string, startedAt: number, usd: number) => shard.run("testSeed:review", { repoId, startedAt, usd, posted: 0 });
      add(app, NOW - DAY, 1);
      add(app, NOW - DAY - 1, 2);
      add(app, NOW - HOUR, 4);
      add(app, NOW - 7 * DAY, 8);
      add(app, NOW - 7 * DAY - 1, 16);
      add(web, NOW - 3 * DAY, 32);
      add(web, NOW + 1, 64);
      const costs = (hours: number, now?: number) => shard.read("overview:repositoryCosts", { hours, ...(now ? { now } : {}) }).value;
      expect(costs(1)).toEqual({ [app]: 4 });
      expect(costs(24)).toEqual({ [app]: 5 });
      expect(costs(7 * 24)).toEqual({ [app]: 15, [web]: 32 });
      expect(costs(30 * 24)).toEqual({ [app]: 31, [web]: 32 });
      expect(costs(30 * 24, NOW + 1)).toEqual({ [app]: 31, [web]: 96 });
    }));
});

describe("spend of the whole organization", () => {
  const spendOf = (shard: Shard) => ({
    pulse: shard.read("overview:pulse").value.current.spendUsd,
    digest: shard.read("digests:generate").value.data.spend.estimatedUsd,
  });

  it("keeps the spend of a deleted endpoint, from the raw scan and from the rollup", () =>
    scratch("deleted-endpoint", (state) => {
      let now = NOW;
      const shard = open(state, () => now);
      shard.engine.migrate();
      const kept = shard.run("testSeed:endpoint", { name: "kept" });
      const deleted = shard.run("testSeed:endpoint", { name: "deleted" });
      for (const endpointId of [kept, deleted]) shard.run("testSeed:oldLedger", { endpointId, from: NOW - DAY, stepMs: 60_000, count: 4 });
      expect(shard.read("testSeed:audit").value.unstamped).toBe(8);
      expect(spendOf(shard)).toEqual({ pulse: 2, digest: 2 });
      shard.run("testSeed:removeEndpoint", { endpointId: deleted });
      expect(spendOf(shard)).toEqual({ pulse: 2, digest: 2 });

      shard.run("testSeed:restartBackfill");
      shard.run("rollups:backfill");
      while (shard.step()) now += 1;
      expect(shard.read("testSeed:audit").value.unstamped).toBe(0);
      expect(spendOf(shard)).toEqual({ pulse: 2, digest: 2 });
    }));

  it("totals a month of 17,000 calls in the digest and says which part of them the stages cover", () =>
    scratch("busy-digest", (state) => {
      let now = NOW;
      const shard = open(state, () => now);
      shard.engine.migrate();
      const busy = shard.run("testSeed:endpoint", { name: "busy" });
      const quiet = shard.run("testSeed:endpoint", { name: "quiet" });
      const stepMs = Math.floor((30 * DAY) / 17_000);
      for (let i = 0; i < 17; i++) {
        shard.run("testSeed:oldLedger", { endpointId: i === 0 ? quiet : busy, from: NOW - 30 * DAY + i * 1000 * stepMs, stepMs, count: 1000 });
      }
      const digest = () => shard.read("digests:generate", { days: 31 });

      // While the rollup is not ready: a bounded answer that says so.
      const early = digest();
      expect(early.documents).toBeLessThan(DOCUMENT_LIMIT);
      expect(early.value.data.spend).toMatchObject({ partial: true, calls: 3_000 });
      expect(early.value.markdown).toContain("older calls are missing");

      shard.run("testSeed:restartBackfill");
      shard.run("rollups:backfill");
      while (shard.step()) now += 1;
      const { value, documents } = digest();
      // Well under what the other parts of the digest leave of the limit.
      expect(documents).toBeLessThan(5_000);
      expect(value.data.spend).toMatchObject({ calls: 17_000, estimatedUsd: 4_250, inputTokens: 170_000 });
      expect(value.data.spend).not.toHaveProperty("partial");
      const [stage] = value.data.spend.topStages;
      expect(value.data.spend.topStagesCalls).toBe(stage.calls);
      expect(stage.calls).toBeGreaterThan(2_900);
      expect(value.markdown).toContain(`Top stages (latest ${stage.calls} calls)`);
      expect(value.html).toContain(`Top stages (latest ${stage.calls} calls)`);
      expect(value.data).not.toHaveProperty("truncated");

      // A period it can read whole is exact to the millisecond.
      const day = shard.read("digests:generate", { days: 1, now: NOW - 5 * DAY }).value.data.spend;
      const at = Array.from({ length: 17_000 }, (_, i) => NOW - 30 * DAY + i * stepMs);
      expect(day.calls).toBe(at.filter((t) => t >= NOW - 6 * DAY && t <= NOW - 5 * DAY).length);
      expect(day).not.toHaveProperty("topStagesCalls");
    }), 60_000);

  it("bounds the reviews and findings of a digest and marks it truncated", () =>
    scratch("many-findings", (state) => {
      const shard = open(state, () => NOW);
      shard.engine.migrate();
      const repoId = shard.run("testSeed:repository", { name: "app" });
      for (let i = 0; i < 9; i++) shard.run("testSeed:review", { repoId, startedAt: NOW - i * HOUR, usd: 0, posted: 2_000 });
      const { value, documents } = shard.read("digests:generate");
      expect(documents).toBeLessThan(DOCUMENT_LIMIT);
      expect(value.data).toMatchObject({ truncated: true, reviews: { total: 9 }, findings: { posted: 5_000 } });
      expect(value.markdown).toContain("more activity than one digest reads");
      expect(value.html).toContain("more activity than one digest reads");
    }), 30_000);
});

describe("what a recorded call re-runs", () => {
  it("reaches the review's own view, not the lists, repository costs or pulse", () =>
    scratch("reruns", (state) => {
      let now = NOW;
      const shard = open(state, () => now);
      shard.engine.migrate();
      const endpointId = shard.run("testSeed:endpoint", { name: "main" });
      const repoId = shard.run("testSeed:repository", { name: "app" });
      const reviewId = shard.run("testSeed:review", { repoId, startedAt: NOW - 60_000, usd: 0, posted: 0, active: true });
      // Finish the one-time counters upgrade before testing steady-state write dependencies.
      shard.run("testSeed:restartBackfill");
      shard.run("rollups:backfill");
      shard.run("rollups:backfill");
      expect(shard.read("testSeed:audit").value.running).toBe(false);
      const read = () => ({ pulse: shard.read("overview:pulse"), costs: shard.read("overview:repositoryCosts") });
      const before = read();

      const recorded = shard.engine.runMutation("usage:record", { ...call, endpointId, reviewId }, ctx as never);
      expect(recorded.changes.map((c) => c.table).sort()).toEqual(["reviewUsage", "usageLedger", "usageLedger__by_hour"]);
      for (const { readSet } of Object.values(before)) expect(shard.engine.matches(readSet, recorded.changes)).toBe(false);

      // The review ends: its usage lands on the row once, and the broad views pick it up, the hour in progress included.
      shard.run("usage:record", { ...call, endpointId, reviewId });
      now += 60_000;
      const ended = shard.engine.runMutation("testSeed:finish", { reviewId }, ctx as never);
      for (const { readSet } of Object.values(before)) expect(shard.engine.matches(readSet, ended.changes)).toBe(true);
      const after = read();
      expect(after.costs.value).toEqual({ [repoId]: 0.5 });
      expect(after.pulse.value.current).toMatchObject({ reviews: 1, completed: 1, spendUsd: 0.5, spendCredits: 1 });
      expect(shard.read("testSeed:audit").value.reviewsInFlight).toBe(0);

      // A late call goes straight to the row.
      shard.run("usage:record", { ...call, endpointId, reviewId });
      expect(read().costs.value).toEqual({ [repoId]: 0.75 });
      // Once the hour is over the pulse reads all of it from the rollup.
      now += HOUR;
      expect(read().pulse.value.current.spendUsd).toBe(0.75);
    }));
});

// ---------------------------------------------------------------------------------------------------------------
// The deployed runtime
// ---------------------------------------------------------------------------------------------------------------

describe("in the Worker", () => {
  const shard = "org:rollups";
  const request = async (path: string, headers: Record<string, string>, body: unknown) => {
    const res = await SELF.fetch(`http://prunae.test${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    const json = (await res.json()) as any;
    expect(json.ok ?? res.ok, JSON.stringify(json)).toBe(true);
    return json.value;
  };
  const run = (fn: string, args: object = {}) => request("/api/_ember/run", { authorization: "Bearer admin-secret" }, { fn, args, shard });
  const query = (fn: string, args: object = {}) => request("/api/query", { authorization: "Bearer user:ana|ana@example.com|Ana|rollups" }, { fn, args, shard });

  it("starts the backfill on the first call and finishes it on the scheduler, with calls in parallel", async () => {
    const endpointId = await run("testSeed:endpoint", { name: "main" });
    await run("testSeed:oldLedger", { endpointId, from: Date.now() - 2 * DAY, stepMs: 60_000, count: 2_000 });
    await Promise.all(Array.from({ length: 40 }, (_, i) => run("usage:record", { ...call, endpointId, createdAt: Date.now() - i * HOUR })));
    await expect.poll(() => run("testSeed:audit"), { timeout: 15_000 }).toMatchObject({ unstamped: 0, running: false });
    const { ledger, rollup } = await run("testSeed:audit");
    expect(rollup).toEqual(ledger);
    expect((await query("usage:summaryByEndpoint"))[0].sevenDay.calls).toBe(2_040);
  });

  it("shows the running cost of a review and keeps it when the review ends", async () => {
    const endpointId = await run("testSeed:endpoint", { name: "live" });
    const repoId = await run("testSeed:repository", { name: "live" });
    const reviewId = await run("testSeed:review", { repoId, startedAt: Date.now(), usd: 0, posted: 0, active: true });
    await run("usage:record", { ...call, endpointId, reviewId });
    const cost = async () => {
      const { review } = await query("reviews:get", { reviewId });
      return [review.estimatedUsd, review.totalInputTokens];
    };
    expect(await cost()).toEqual([0.25, 10]);
    await run("usage:record", { ...call, endpointId, reviewId });
    expect(await cost()).toEqual([0.5, 20]);
    await run("usage:record", { ...call, endpointId, reviewId, rollupReview: false });
    await run("reviews:markStatus", { reviewId, status: "failed", error: "x" });
    expect(await cost()).toEqual([0.5, 20]);
    expect((await query("reviews:listByRepo", { repoId }))[0].estimatedUsd).toBe(0.5);
  });
});
