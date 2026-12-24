import type { Severity } from "@/components/reviews/types";
import {
  percentile,
  scoreCounts,
  type ArmScore,
  type BacktestConfig,
  type BacktestFixture,
  type BacktestRun,
  type CorrectionDetail,
  type FindingDiffRow,
  type FixtureArmResult,
  type PeerRecallReport,
  type ReasoningEffort,
  type RegressionReport,
} from "@/lib/use-quality-data";

/**
 * Preview Quality Lab: a fixture library, a deterministic paired-backtest simulator and a peer-recall report. Kept
 * apart from the live adapter so nothing here can leak into a live session.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/* -------------------------------------------------------------------------------------------------------------------
 * Fixture library (R2-archived PR snapshots with labelled ground truth)
 * ----------------------------------------------------------------------------------------------------------------- */

type FixtureSeed = Omit<BacktestFixture, "a" | "b" | "r2Key"> & { paths: string[] };

const FIXTURE_SEEDS: readonly FixtureSeed[] = [
  {
    id: "fx_ember_318",
    repoFullName: "freecorps/ember",
    prNumber: 318,
    title: "fix(workflows): resume step after DO eviction loses journal cursor",
    sizeBytes: 412_000,
    groundTruth: 4,
    paths: ["packages/workflows/src/journal.ts", "packages/workflows/src/step.ts", "packages/workflows/src/replay.ts"],
  },
  {
    id: "fx_ember_315",
    repoFullName: "freecorps/ember",
    prNumber: 315,
    title: "perf(sync): batch subscription diffs per tick",
    sizeBytes: 1_870_000,
    groundTruth: 3,
    paths: ["packages/sync/src/batcher.ts", "packages/sync/src/diff.ts"],
  },
  {
    id: "fx_prunae_131",
    repoFullName: "freecorps/prunae",
    prNumber: 131,
    title: "feat(github): installation token cache with early refresh",
    sizeBytes: 286_000,
    groundTruth: 3,
    paths: ["apps/api/src/github/auth.ts", "apps/api/src/github/client.ts"],
  },
  {
    id: "fx_prunae_127",
    repoFullName: "freecorps/prunae",
    prNumber: 127,
    title: "feat(webhooks): dedupe deliveries on the global directory",
    sizeBytes: 198_000,
    groundTruth: 2,
    paths: ["apps/api/ember/http.ts", "apps/api/src/github/signature.ts"],
  },
  {
    id: "fx_od_41",
    repoFullName: "freecorps/opendesign-sdk",
    prNumber: 41,
    title: "feat: rolling 5h allowance window",
    sizeBytes: 154_000,
    groundTruth: 2,
    paths: ["src/allowance.ts", "src/plans.ts"],
  },
  {
    id: "fx_ember_309",
    repoFullName: "freecorps/ember",
    prNumber: 309,
    title: "feat(workpool): priority lanes with reserved headroom",
    sizeBytes: 534_000,
    groundTruth: 5,
    paths: ["packages/workpool/src/pool.ts", "packages/workpool/src/lanes.ts", "packages/workpool/src/lease.ts"],
  },
  {
    id: "fx_prunae_122",
    repoFullName: "freecorps/prunae",
    prNumber: 122,
    title: "feat(core): unified diff parser handles renames and binary hunks",
    sizeBytes: 362_000,
    groundTruth: 3,
    paths: ["packages/core/src/diff.ts", "packages/core/src/filters.ts"],
  },
  {
    id: "fx_ember_301",
    repoFullName: "freecorps/ember",
    prNumber: 301,
    title: "fix(auth): org switch keeps the previous shard's socket open",
    sizeBytes: 241_000,
    groundTruth: 2,
    paths: ["packages/auth/src/session.ts", "packages/client/src/socket.ts"],
  },
];

function r2Key(seed: Pick<FixtureSeed, "repoFullName" | "prNumber">): string {
  return `fixtures/${seed.repoFullName}/pr-${seed.prNumber}.tar.zst`;
}

export function previewFixtureLibrary(): BacktestFixture[] {
  return FIXTURE_SEEDS.map(({ paths: _paths, ...seed }) => ({ ...seed, r2Key: r2Key(seed) }));
}

/* -------------------------------------------------------------------------------------------------------------------
 * Deterministic simulator
 * ----------------------------------------------------------------------------------------------------------------- */

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32: small, seedable, good enough for fixtures. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ModelProfile {
  recall: number;
  falsePositives: number;
  latencyMs: number;
  usd: number;
  /** OpenDesign Cloud credit multiplier; 0 for models billed outside a plan. */
  credits: number;
}

const MODEL_PROFILES: Record<string, ModelProfile> = {
  "deepseek-v4.1-flash": { recall: 0.74, falsePositives: 0.85, latencyMs: 38_000, usd: 0.052, credits: 0.5 },
  "deepseek-v4.1-flash-eco": { recall: 0.66, falsePositives: 1.15, latencyMs: 31_000, usd: 0.028, credits: 0.27 },
  "claude-sonnet-5-5": { recall: 0.8, falsePositives: 0.62, latencyMs: 52_000, usd: 0.21, credits: 0 },
  "claude-opus-5-5": { recall: 0.85, falsePositives: 0.45, latencyMs: 84_000, usd: 0.62, credits: 0 },
  "claude-haiku-5-5": { recall: 0.62, falsePositives: 1.3, latencyMs: 22_000, usd: 0.06, credits: 0 },
};

const DEFAULT_PROFILE: ModelProfile = { recall: 0.7, falsePositives: 1, latencyMs: 45_000, usd: 0.1, credits: 0 };

const REASONING_SHIFT: Record<ReasoningEffort, { recall: number; fp: number; time: number }> = {
  none: { recall: -0.07, fp: 0.25, time: 0.6 },
  low: { recall: -0.025, fp: 0.1, time: 0.8 },
  medium: { recall: 0, fp: 0, time: 1 },
  high: { recall: 0.035, fp: -0.15, time: 1.35 },
};

function profile(config: BacktestConfig): ModelProfile {
  const base = MODEL_PROFILES[config.model] ?? DEFAULT_PROFILE;
  const shift = REASONING_SHIFT[config.reasoning];
  // Newer prompt revisions tighten precision a little.
  const promptBonus = config.promptRevision.endsWith("12") ? 0.012 : 0;
  return {
    recall: Math.min(0.97, Math.max(0.2, base.recall + shift.recall + promptBonus)),
    falsePositives: Math.max(0.1, base.falsePositives + shift.fp - promptBonus * 4),
    latencyMs: base.latencyMs * shift.time,
    usd: base.usd * shift.time,
    credits: base.credits,
  };
}

const TITLES: readonly { title: string; severity: Severity }[] = [
  { title: "Cursor read before the eviction fence", severity: "high" },
  { title: "Retry counter resets on rehydration", severity: "medium" },
  { title: "Unbounded scan on every wake-up", severity: "medium" },
  { title: "Error branch leaves the socket open", severity: "high" },
  { title: "Token refreshed after expiry under clock skew", severity: "high" },
  { title: "Diffs queued mid-flush are dropped", severity: "critical" },
  { title: "Missing constant-time compare on signature", severity: "critical" },
  { title: "Window boundary off by one minute", severity: "low" },
  { title: "Lane lease never released on abort", severity: "high" },
  { title: "Rename hunk loses the old path", severity: "medium" },
  { title: "Speculative naming refactor", severity: "info" },
  { title: "Comment restates the code", severity: "info" },
  { title: "Possible null deref (guarded upstream)", severity: "low" },
  { title: "Prefer early return for readability", severity: "info" },
];

function pick<T>(list: readonly T[], r: number): T {
  return list[Math.floor(r * list.length) % list.length] as T;
}

interface FullFixture {
  fixture: BacktestFixture;
  diff: FindingDiffRow[];
}

/** Replays one fixture through both arms. Paired: each labelled issue draws once and both arms judge that draw. */
function simulateFixture(seed: FixtureSeed, configA: BacktestConfig, configB: BacktestConfig, runSeed: string) {
  const r = rng(hash(`${runSeed}:${seed.id}`));
  const pa = profile(configA);
  const pb = profile(configB);
  const diff: FindingDiffRow[] = [];
  const counts = { a: { found: 0, matched: 0 }, b: { found: 0, matched: 0 } };
  let n = 0;
  const push = (kind: FindingDiffRow["kind"], truth: FindingDiffRow["truth"]) => {
    const entry = pick(truth === "tp" ? TITLES.slice(0, 10) : TITLES.slice(10), r());
    diff.push({
      id: `${seed.id}_${n++}`,
      fixtureId: seed.id,
      kind,
      truth,
      severity: entry.severity,
      path: pick(seed.paths, r()),
      line: 12 + Math.floor(r() * 280),
      title: entry.title,
    });
  };

  for (let i = 0; i < seed.groundTruth; i++) {
    const draw = r();
    const jitter = (r() - 0.5) * 0.16;
    const inA = draw < pa.recall;
    const inB = draw + jitter < pb.recall;
    if (inA) counts.a.matched++;
    if (inB) counts.b.matched++;
    if (inA && inB) push("matched", "tp");
    else if (inB) push("new", "tp");
    else if (inA) push("dropped", "tp");
  }

  const fpA = Math.floor(pa.falsePositives + r());
  const fpB = Math.floor(pb.falsePositives + r());
  const sharedFp = Math.min(fpA, fpB, Math.round(r() * Math.min(fpA, fpB)));
  for (let i = 0; i < sharedFp; i++) push("matched", "fp");
  for (let i = 0; i < fpB - sharedFp; i++) push("new", "fp");
  for (let i = 0; i < fpA - sharedFp; i++) push("dropped", "fp");

  counts.a.found = counts.a.matched + fpA;
  counts.b.found = counts.b.matched + fpB;
  const sizeFactor = 0.6 + seed.sizeBytes / 1_500_000;
  const arm = (p: ModelProfile, c: { found: number; matched: number }): FixtureArmResult => ({
    found: c.found,
    matched: c.matched,
    latencyMs: Math.round(p.latencyMs * sizeFactor * (0.85 + r() * 0.3)),
    usd: Number((p.usd * sizeFactor * (0.9 + r() * 0.2)).toFixed(4)),
  });

  const { paths: _paths, ...rest } = seed;
  const full: FullFixture = {
    fixture: { ...rest, r2Key: r2Key(seed), a: arm(pa, counts.a), b: arm(pb, counts.b) },
    diff,
  };
  return full;
}

function aggregate(fixtures: readonly BacktestFixture[], arm: "a" | "b", credits: number): ArmScore | undefined {
  const scored = fixtures.filter((f) => f[arm] !== undefined);
  if (scored.length === 0) return undefined;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let usd = 0;
  const latencies: number[] = [];
  for (const fixture of scored) {
    const result = fixture[arm] as FixtureArmResult;
    tp += result.matched;
    fp += result.found - result.matched;
    fn += fixture.groundTruth - result.matched;
    usd += result.usd;
    latencies.push(result.latencyMs);
  }
  return {
    ...scoreCounts(tp, fp, fn),
    truePositives: tp,
    falsePositives: fp,
    falseNegatives: fn,
    latencyP50Ms: percentile(latencies, 50),
    latencyP90Ms: percentile(latencies, 90),
    usd,
    planCredits: usd * credits,
  };
}

export interface SimulatedRun {
  /** The finished run, every fixture scored. */
  final: BacktestRun;
  /** The run as it looks after `done` fixtures (`done` = total equals `final`). */
  at: (done: number) => BacktestRun;
}

export interface SimulateOptions {
  id: string;
  name: string;
  createdAt: number;
  configA: BacktestConfig;
  configB: BacktestConfig;
  /** R2 keys to replay; empty means the whole library. */
  fixtureKeys: readonly string[];
  /** Fixed per run so a re-render never reshuffles results. */
  seed?: string;
  /** Takes this long per fixture (only `completedAt` uses it). */
  msPerFixture?: number;
}

export function simulateBacktest(options: SimulateOptions): SimulatedRun {
  const { id, name, createdAt, configA, configB } = options;
  const keys = new Set(options.fixtureKeys);
  const seeds = keys.size === 0 ? FIXTURE_SEEDS : FIXTURE_SEEDS.filter((s) => keys.has(r2Key(s)));
  const runSeed = options.seed ?? id;
  const full = seeds.map((seed) => simulateFixture(seed, configA, configB, runSeed));
  const creditsA = profile(configA).credits;
  const creditsB = profile(configB).credits;
  const msPerFixture = options.msPerFixture ?? 95_000;

  const at = (done: number): BacktestRun => {
    const count = Math.max(0, Math.min(full.length, done));
    // Unscored fixtures stay listed (queued) without arm results.
    const fixtures = full.map((f, i) => {
      if (i < count) return f.fixture;
      const { a: _a, b: _b, ...queued } = f.fixture;
      return queued;
    });
    const scoreA = aggregate(fixtures, "a", creditsA);
    const scoreB = aggregate(fixtures, "b", creditsB);
    const finished = count === full.length;
    return {
      id,
      name,
      status: finished ? "completed" : count === 0 ? "queued" : "running",
      createdAt,
      ...(finished ? { completedAt: createdAt + full.length * msPerFixture } : {}),
      progress: { done: count, total: full.length },
      configA,
      configB,
      ...(scoreA ? { scoreA } : {}),
      ...(scoreB ? { scoreB } : {}),
      fixtures,
      diff: full.slice(0, count).flatMap((f) => f.diff),
    };
  };

  return { final: at(full.length), at };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Preview state
 * ----------------------------------------------------------------------------------------------------------------- */

export const BASELINE: BacktestConfig = {
  label: "Baseline",
  model: "deepseek-v4.1-flash",
  reasoning: "medium",
  promptRevision: "prompts@2026.11",
};

export const CANDIDATE: BacktestConfig = {
  label: "Candidate",
  model: "deepseek-v4.1-flash",
  reasoning: "high",
  promptRevision: "prompts@2026.12",
};

export function createPreviewBacktests(now: number): BacktestRun[] {
  const latest = simulateBacktest({
    id: "bt_0142",
    name: "bt-0142",
    createdAt: now - 3 * HOUR,
    configA: BASELINE,
    configB: CANDIDATE,
    fixtureKeys: [],
  }).final;

  const eco = simulateBacktest({
    id: "bt_0141",
    name: "bt-0141",
    createdAt: now - 1 * DAY - 2 * HOUR,
    configA: BASELINE,
    configB: { label: "Eco", model: "deepseek-v4.1-flash-eco", reasoning: "medium", promptRevision: "prompts@2026.11" },
    fixtureKeys: [],
  }).final;

  const failedSim = simulateBacktest({
    id: "bt_0140",
    name: "bt-0140",
    createdAt: now - 3 * DAY,
    configA: BASELINE,
    configB: { label: "Sonnet", model: "claude-sonnet-5-5", reasoning: "low", promptRevision: "prompts@2026.11" },
    fixtureKeys: [],
  });
  const partial = failedSim.at(5);
  const failed: BacktestRun = {
    ...partial,
    status: "failed",
    completedAt: partial.createdAt + 9 * MIN,
    error: "Fixture bundle missing in R2: fixtures/freecorps/ember/pr-309.tar.zst",
  };

  return [latest, eco, failed];
}

export function createPreviewPeerRecall(now: number): PeerRecallReport {
  return {
    windowLabel: "Last 30 days · 214 merged PRs",
    generatedAt: now - 40 * MIN,
    sources: [
      { id: "peer_alpha", label: "peer-alpha[bot]", kind: "bot", issues: 46, recalledByPrunae: 39, prunaeOnly: 21 },
      { id: "peer_beta", label: "peer-beta[bot]", kind: "bot", issues: 31, recalledByPrunae: 24, prunaeOnly: 28 },
      { id: "bugfix", label: "Post-merge bugfixes", kind: "bugfix", issues: 18, recalledByPrunae: 10, prunaeOnly: 0 },
    ],
    misses: [
      {
        id: "miss_1",
        sourceId: "bugfix",
        repoFullName: "freecorps/ember",
        prNumber: 296,
        path: "packages/storage/src/batch.ts",
        line: 88,
        severity: "high",
        summary: "Sequential `await storage.get()` inside a loop; fixed by a batched get two days after merge.",
        proposalId: "prop_1",
      },
      {
        id: "miss_2",
        sourceId: "peer_alpha",
        repoFullName: "freecorps/prunae",
        prNumber: 118,
        path: "apps/api/ember/reviews.ts",
        line: 142,
        severity: "medium",
        summary: "Per-row `await` over Durable Object storage in the findings writer.",
        proposalId: "prop_1",
      },
      {
        id: "miss_3",
        sourceId: "bugfix",
        repoFullName: "freecorps/opendesign-sdk",
        prNumber: 38,
        path: "migrations/0007_plans.sql",
        line: 4,
        severity: "high",
        summary: "NOT NULL column added without a default; the deploy failed on existing rows.",
        proposalId: "prop_2",
      },
      {
        id: "miss_4",
        sourceId: "peer_beta",
        repoFullName: "freecorps/ember",
        prNumber: 304,
        path: "packages/client/src/socket.ts",
        line: 211,
        severity: "medium",
        summary: "Error branch returns without closing the WebSocket.",
        proposalId: "prop_3",
      },
      {
        id: "miss_5",
        sourceId: "peer_alpha",
        repoFullName: "freecorps/prunae",
        prNumber: 109,
        path: "apps/web/src/lib/ember.tsx",
        line: 63,
        severity: "low",
        summary: "JSON parse error swallowed without telling the user the API is missing.",
      },
    ],
    proposals: [
      {
        id: "prop_1",
        rule: "Flag `await` on Durable Object storage inside loops; batch with `storage.get([...keys])` or `storage.put(map)`.",
        pathGlob: "**/*.ts",
        evidence: 4,
        projectedRecallGain: 0.031,
        status: "pending",
      },
      {
        id: "prop_2",
        rule: "When a migration adds a NOT NULL column, require a default or a backfill in the same PR.",
        pathGlob: "**/migrations/**",
        evidence: 3,
        projectedRecallGain: 0.022,
        status: "pending",
      },
      {
        id: "prop_3",
        rule: "Check that WebSocket handlers close the socket on every error branch.",
        repoFullName: "freecorps/ember",
        pathGlob: "packages/client/**",
        evidence: 2,
        projectedRecallGain: 0.012,
        status: "approved",
      },
    ],
  };
}

/** What GitHub would answer for the preview's one open correction. */
export function previewCorrection(): CorrectionDetail {
  return {
    changes: [
      {
        path: "src/orders.ts",
        change: "added",
        line: 41,
        endLine: 42,
        code: "    if (!(await this.lock(order.id))) return;\n    await pay(order);",
      },
      { path: "src/orders.ts", change: "removed", line: 41, endLine: 41, code: "    await pay(order);" },
    ],
    total: 2,
    tests: ["test/orders.test.ts"],
  };
}

export function createPreviewRegressions(now: number): RegressionReport {
  return {
    enabled: true,
    corrections: [
      {
        reviewId: "review_212",
        repoFullName: "freecorps/ember",
        prNumber: 212,
        prTitle: "Charge orders from the payment webhook",
        fixSha: "4be1c09d7a52f3e68b90c1d2e3f4a5b6c7d8e9f0",
        fixKind: "fix",
        dismissible: true,
      },
    ],
    memories: [
      {
        id: "memory_1",
        repoFullName: "freecorps/prunae",
        prNumber: 87,
        fixSha: "9a7d3e10c4b5f6e7d8c9b0a1f2e3d4c5b6a79881",
        fixKind: "revert",
        path: "apps/api/src/session.ts",
        symbol: "refreshSession",
        change: "removed",
        line: 58,
        endLine: 58,
        code: "  if (expiresAt > now) return renew(session);",
        condition: "An expired session is renewed instead of being refused, because the comparison is inverted.",
        testPath: "apps/api/test/session.test.ts",
        checks: 3,
        alerts: 1,
        status: "active",
        createdAt: now - 6 * 86_400_000,
      },
    ],
  };
}
