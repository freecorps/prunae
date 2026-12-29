/**
 * `eval run` / `eval score`: replays fixtures through `stagedArmRunner` and scores the posted findings.
 *
 * Clock: by default the review runtime's clock is frozen for the run, so stage budgets never expire and the pipeline
 * takes the same path on a live run and on a cached replay (each call still has its transport deadline). That matches
 * production, where parts run in parallel on their own stage clocks, better than letting one fixture's parts share a
 * single budget sequentially. `realClock: true` restores wall-clock budgets.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmRequest, LlmResult } from "../../src/llm/client.ts";
import type { ArmFinding, BacktestArmConfig } from "../../src/quality/backtest.ts";
import { stagedArmRunner } from "../../src/quality/staged.ts";
import type { GenerationSettings } from "../../src/review/focus.ts";
import { getReviewRuntime, setReviewRuntime } from "../../src/review/runtime.ts";
import { describeEndpoint, endpointIdentity, scrub, type EvalEndpoint } from "./endpoint.ts";
import { CACHE_DIR, RESULTS_DIR, readJson, writeJson } from "./io.ts";
import { JUDGE_SYSTEM_PROMPT, judgeRequest, parseJudgeVerdict } from "./judge.ts";
import { CacheMissError, DiskCache, Semaphore, createCompleter, type CallRecord } from "./llm.ts";
import { renderReport } from "./report.ts";
import {
  DEFAULT_LINE_TOLERANCE,
  labelHitCounts,
  scoreFixture,
  spread,
  summarizeRepeat,
  type FixtureOutput,
  type FixtureScore,
  type Judge,
  type PostedFinding,
  type RepeatSummary,
  type Spread,
} from "./score.ts";
import type { EvalFixture, ScoredFixture } from "./types.ts";

export type JudgeMode = "llm" | "proximity";

/** `run.json`: what was run, never a credential. */
export interface RunMeta {
  runId: string;
  label?: string;
  createdAt: string;
  gitSha: string | null;
  endpoint: string;
  provider: string;
  baseUrl: string;
  model: string;
  reviewReasoning: string;
  verifyReasoning: string;
  judgeModel: string;
  /** Verification model, when it differs from `model`. */
  verifyModel?: string;
  repeat: number;
  clock: "frozen" | "real";
  /** Stopped after the reviewing stage (`--drafts-only`): only draft metrics mean anything. */
  draftsOnly?: boolean;
  /** Generation overrides on top of the balanced profile (`--passes`, `--lookup-rounds`, `--samples`, …). */
  generation?: Partial<GenerationSettings>;
  /** `--part-tokens`: chunk size override. */
  partTokens?: number;
  maxVerifiedDrafts?: number;
  fixtures: string[];
  /** Includes base/head, full context and labels. Absent in older runs. */
  fixtureHashes?: Record<string, string>;
}

/** `score.json`. */
export interface RunScore {
  runId: string;
  scoredAt: string;
  tolerance: number;
  judge: JudgeMode;
  scorer?: string;
  repeats: RepeatSummary[];
  variance: Record<"recall" | "mustNotPost" | "commentsPerPr" | "extrasPerPr" | "usdPerPr" | "draftRecall" | "draftsPerPr" | "gatedDraftRecall", Spread>;
  /** `<fixture>/<label>` → repeats that hit it. */
  labelHits: Record<string, number>;
  judgeCost: { calls: number; cachedCalls: number; usd: number; unclear: number; errors?: number };
  fixtures: FixtureScore[];
}

export interface RunOptions {
  endpoint: EvalEndpoint;
  fixtures: EvalFixture[];
  only?: ReadonlySet<string>;
  limit?: number;
  repeat?: number;
  /** Fixtures replayed at once (default 4). */
  concurrency?: number;
  tolerance?: number;
  judge?: JudgeMode;
  cache?: boolean;
  cacheOnly?: boolean;
  realClock?: boolean;
  /** Stop each replay after the reviewing stage (no critique): measures generation alone, cheaply. */
  draftsOnly?: boolean;
  /** Generation overrides on top of the balanced profile. */
  generation?: Partial<GenerationSettings>;
  /** Part size for chunking (`maxPartTokens`, default 24 000). */
  partTokens?: number;
  maxVerifiedDrafts?: number;
  label?: string;
  resultsDir?: string;
  cacheDir?: string;
  /** Replaces the endpoint (smoke runs and tests). */
  stub?: (request: LlmRequest) => Promise<LlmResult>;
  /** Spend caps per fixture replay. */
  maxCallsPerFixture?: number;
  maxUsdPerFixture?: number;
  log?: (line: string) => void;
}

const FROZEN_NOW = Date.UTC(2026, 0, 1);

function gitSha(): string | null {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

async function pool<T>(items: readonly T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export function selectFixtures(fixtures: readonly EvalFixture[], only?: ReadonlySet<string>, limit?: number): EvalFixture[] {
  const picked = only ? fixtures.filter((f) => only.has(f.id) || only.has(f.repo)) : [...fixtures];
  return limit !== undefined && limit > 0 ? picked.slice(0, limit) : picked;
}

export async function replayFixture(
  fixture: EvalFixture,
  repeat: number,
  deps: { endpoint: EvalEndpoint; cache: DiskCache<LlmResult> | null; semaphore: Semaphore; cacheOnly?: boolean; stub?: RunOptions["stub"]; maxCalls?: number; maxUsd?: number; draftsOnly?: boolean },
): Promise<FixtureOutput> {
  const completer = createCompleter({
    endpoint: deps.endpoint,
    cache: deps.cache,
    salt: repeat === 0 ? "" : `r${repeat}`,
    semaphore: deps.semaphore,
    ...(deps.cacheOnly ? { cacheOnly: true } : {}),
    ...(deps.stub ? { stub: deps.stub } : {}),
    maxCalls: deps.maxCalls ?? 60,
    maxUsd: deps.maxUsd ?? 2,
  });
  const config: BacktestArmConfig = {
    label: "eval",
    model: deps.endpoint.model,
    reasoning: deps.endpoint.reviewReasoning,
    critiqueReasoning: deps.endpoint.verifyReasoning,
    ...(deps.endpoint.verifyModel !== deps.endpoint.model ? { critiqueModel: deps.endpoint.verifyModel } : {}),
    promptRevision: "eval",
    pipeline: "staged",
  };
  const notes: string[] = [];
  let drafts: PostedFinding[] | undefined;
  let gatedDrafts: PostedFinding[] | undefined;
  const asPosted = (list: readonly ArmFinding[]): PostedFinding[] =>
    list.map((f, i) => ({
      id: `d${f.id ?? i}`,
      path: f.path,
      line: f.line,
      ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
      severity: f.severity,
      category: f.category,
      title: f.title,
      body: f.body,
      confidence: f.confidence,
      ...(f.pass !== undefined ? { pass: f.pass } : {}),
    }));
  const started = Date.now();
  try {
    const out = await stagedArmRunner({
      arm: "a",
      config,
      fixture: fixture.bundle,
      complete: completer.complete,
      progressNotes: notes,
      onDrafts: (list) => {
        drafts = asPosted(list);
      },
      onGatedDrafts: (list) => {
        gatedDrafts = asPosted(list);
      },
      ...(deps.draftsOnly ? { draftsOnly: true } : {}),
    });
    const findings: PostedFinding[] = out.findings.map((f, i) => ({
      id: (f as { id?: string }).id ?? `p${i}`,
      path: f.path,
      line: f.line,
      ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
      severity: f.severity,
      category: f.category,
      title: f.title,
      body: f.body,
      confidence: f.confidence,
      ...((f as { critiqueGrade?: string }).critiqueGrade ? { critiqueGrade: (f as { critiqueGrade?: string }).critiqueGrade! } : {}),
    }));
    return { fixtureId: fixture.id, repo: fixture.repo, repeat, status: "ok", findings, ...(drafts ? { drafts } : {}), ...(gatedDrafts ? { gatedDrafts } : {}), notes: out.notes ?? notes, calls: completer.calls, wallMs: Date.now() - started };
  } catch (error) {
    const message = scrub(error instanceof Error ? error.message : String(error), deps.endpoint).slice(0, 500);
    return { fixtureId: fixture.id, repo: fixture.repo, repeat, status: "failed", error: message, findings: [], ...(drafts ? { drafts } : {}), ...(gatedDrafts ? { gatedDrafts } : {}), notes, calls: completer.calls, wallMs: Date.now() - started };
  }
}

export async function runEval(options: RunOptions): Promise<string> {
  const log = options.log ?? (() => {});
  const fixtures = selectFixtures(options.fixtures, options.only, options.limit);
  if (fixtures.length === 0) throw new Error("no fixtures selected (run `eval build` first, or check --only)");
  const repeat = options.repeat ?? 1;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
  const runId = options.label ? `${stamp}-${options.label.replace(/[^\w.-]+/g, "-")}` : stamp;
  const dir = join(options.resultsDir ?? RESULTS_DIR, runId);
  mkdirSync(join(dir, "outputs"), { recursive: true });
  const identity = endpointIdentity(options.endpoint);
  const meta: RunMeta = {
    runId,
    ...(options.label ? { label: options.label } : {}),
    createdAt: new Date().toISOString(),
    gitSha: gitSha(),
    endpoint: options.stub ? "stub" : describeEndpoint(options.endpoint),
    provider: identity.provider,
    baseUrl: identity.baseUrl,
    model: options.endpoint.model,
    reviewReasoning: options.endpoint.reviewReasoning,
    verifyReasoning: options.endpoint.verifyReasoning,
    judgeModel: options.endpoint.judgeModel,
    ...(options.endpoint.verifyModel !== options.endpoint.model ? { verifyModel: options.endpoint.verifyModel } : {}),
    repeat,
    clock: options.realClock ? "real" : "frozen",
    ...(options.draftsOnly ? { draftsOnly: true } : {}),
    ...(options.generation ? { generation: options.generation } : {}),
    ...(options.partTokens ? { partTokens: options.partTokens } : {}),
    ...(options.maxVerifiedDrafts !== undefined ? { maxVerifiedDrafts: options.maxVerifiedDrafts } : {}),
    fixtures: fixtures.map((f) => f.id),
    fixtureHashes: Object.fromEntries(fixtures.map(f => [f.id, createHash("sha256").update(JSON.stringify(f)).digest("hex")])),
  };
  writeJson(join(dir, "run.json"), meta);
  // Labels as scored, so a later dataset edit never changes how this run re-scores.
  writeJson(join(dir, "labels.json"), fixtures.map((f) => ({ id: f.id, repo: f.repo, labels: f.labels })));

  // A stub must never seed the real response cache.
  const cache = options.cache === false || options.stub ? null : new DiskCache<LlmResult>(join(options.cacheDir ?? CACHE_DIR, "llm"));
  const semaphore = new Semaphore(options.endpoint.maxInFlight);
  const previous = getReviewRuntime();
  setReviewRuntime({
    ...previous,
    ...(options.maxVerifiedDrafts !== undefined ? { maxVerifiedDrafts: options.maxVerifiedDrafts } : {}),
    ...(options.realClock ? {} : { now: () => FROZEN_NOW }),
    ...(options.generation ? { generation: { ...previous.generation, ...options.generation } } : {}),
    ...(options.partTokens ? { chunk: { ...previous.chunk, maxPartTokens: options.partTokens } } : {}),
  });
  try {
    const jobs = Array.from({ length: repeat }, (_, r) => fixtures.map((f) => ({ fixture: f, repeat: r }))).flat();
    let done = 0;
    await pool(jobs, options.concurrency ?? 4, async ({ fixture, repeat: r }) => {
      const output = await replayFixture(fixture, r, {
        endpoint: options.endpoint,
        cache,
        semaphore,
        ...(options.cacheOnly ? { cacheOnly: true } : {}),
        ...(options.stub ? { stub: options.stub } : {}),
        ...(options.maxCallsPerFixture !== undefined ? { maxCalls: options.maxCallsPerFixture } : {}),
        ...(options.maxUsdPerFixture !== undefined ? { maxUsd: options.maxUsdPerFixture } : {}),
        ...(options.draftsOnly ? { draftsOnly: true } : {}),
      });
      writeJson(join(dir, "outputs", `${fixture.id.replace("#", "-")}.r${r}.json`), output);
      done++;
      const cached = output.calls.filter((c) => c.cached).length;
      log(`[${done}/${jobs.length}] ${fixture.id} r${r}: ${output.status}${output.error ? ` (${output.error.slice(0, 120)})` : ""} drafts=${output.drafts?.length ?? "?"} gated=${output.gatedDrafts?.length ?? "?"} posted=${output.findings.length} calls=${output.calls.length} cached=${cached}`);
    });
  } finally {
    setReviewRuntime(Object.keys(previous).length ? previous : null);
  }
  await scoreRunDir(dir, {
    endpoint: options.endpoint,
    cache,
    ...(options.judge ? { judge: options.judge } : {}),
    ...(options.tolerance !== undefined ? { tolerance: options.tolerance } : {}),
    ...(options.stub ? { stub: options.stub } : {}),
    ...(options.cacheOnly ? { cacheOnly: true } : {}),
    log,
  });
  return dir;
}

export interface ScoreDirOptions {
  endpoint: EvalEndpoint | null;
  judge?: JudgeMode;
  tolerance?: number;
  cache?: DiskCache<LlmResult> | null;
  cacheOnly?: boolean;
  stub?: RunOptions["stub"];
  log?: (line: string) => void;
}

export function readOutputs(dir: string): FixtureOutput[] {
  const outDir = join(dir, "outputs");
  if (!existsSync(outDir)) return [];
  return readdirSync(outDir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => readJson<FixtureOutput>(join(outDir, f)));
}

/** Scores (or re-scores) a run directory: judge verdicts come from the cache when the same pair was judged before. */
export async function scoreRunDir(dir: string, options: ScoreDirOptions): Promise<RunScore> {
  const meta = readJson<RunMeta>(join(dir, "run.json"));
  const fixtures: ScoredFixture[] = readJson<ScoredFixture[]>(join(dir, "labels.json")).map((f) => ({ id: f.id, repo: f.repo, labels: f.labels }));
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  const outputs = readOutputs(dir);
  const mode: JudgeMode = options.judge ?? "llm";
  const tolerance = options.tolerance ?? DEFAULT_LINE_TOLERANCE;
  let judgeCalls: readonly CallRecord[] = [];
  let judgeErrors = 0;
  let judge: Judge = async () => true;
  if (mode === "llm") {
    if (!options.endpoint) throw new Error("the llm judge needs an endpoint (or pass --judge proximity)");
    const endpoint = options.endpoint;
    const completer = createCompleter({
      endpoint,
      cache: options.cache === undefined ? new DiskCache<LlmResult>(join(CACHE_DIR, "llm")) : options.cache,
      salt: "judge",
      semaphore: new Semaphore(endpoint.maxInFlight),
      ...(options.cacheOnly ? { cacheOnly: true } : {}),
      ...(options.stub ? { stub: options.stub } : {}),
    });
    judge = async (label, finding) => {
      try {
        const result = await completer.complete(
          judgeRequest(
            endpoint.judgeModel,
            { path: label.path, line: label.line, ...(label.endLine !== undefined ? { endLine: label.endLine } : {}), text: label.description },
            { path: finding.path, line: finding.line, ...(finding.endLine !== undefined ? { endLine: finding.endLine } : {}), text: `${finding.title}\n${finding.body}` },
          ),
          { stage: "judge" },
        );
        return parseJudgeVerdict(result.text);
      } catch (error) {
        // A replay that is missing a verdict must fail, not score the pair as a miss.
        if (error instanceof CacheMissError) throw error;
        // Transport failures (after retries) leave the pair unmatched; they are counted and flagged in the report.
        judgeErrors++;
        return null;
      }
    };
    judgeCalls = completer.calls;
  }
  // Fixtures are scored concurrently (the judge's semaphore caps requests); the order of `scores` stays the outputs'.
  const scored: (FixtureScore | undefined)[] = new Array(outputs.length);
  await pool(outputs.map((output, i) => ({ output, i })), 8, async ({ output, i }) => {
    const fixture = byId.get(output.fixtureId);
    if (fixture) scored[i] = await scoreFixture(fixture, output, { tolerance, judge });
  });
  const scores = scored.filter((s): s is FixtureScore => s !== undefined);
  const repeats: RepeatSummary[] = [];
  for (let r = 0; r < meta.repeat; r++) {
    repeats.push(summarizeRepeat(r, fixtures, outputs.filter((o) => o.repeat === r), scores.filter((s) => s.repeat === r)));
  }
  const score: RunScore = {
    runId: meta.runId,
    scoredAt: new Date().toISOString(),
    tolerance,
    judge: mode,
    scorer: mode === "proximity" ? "proximity" : createHash("sha256").update(JSON.stringify([options.stub ? "stub" : options.endpoint && endpointIdentity(options.endpoint), options.endpoint?.judgeModel, JUDGE_SYSTEM_PROMPT, judgeRequest.toString(), parseJudgeVerdict.toString()])).digest("hex"),
    repeats,
    variance: {
      recall: spread(repeats.map((r) => r.recall.rate)),
      mustNotPost: spread(repeats.map((r) => r.mustNotPost.rate)),
      commentsPerPr: spread(repeats.map((r) => r.commentsPerPr)),
      extrasPerPr: spread(repeats.map((r) => r.extrasPerPr)),
      usdPerPr: spread(repeats.map((r) => r.usdPerPr)),
      draftRecall: spread(repeats.map((r) => r.drafts?.recall.rate ?? 0)),
      draftsPerPr: spread(repeats.map((r) => r.drafts?.perPr ?? 0)),
      gatedDraftRecall: spread(repeats.map((r) => r.gatedDrafts?.recall.rate ?? 0)),
    },
    labelHits: labelHitCounts(scores),
    judgeCost: {
      calls: judgeCalls.length,
      cachedCalls: judgeCalls.filter((c) => c.cached).length,
      usd: judgeCalls.reduce((a, c) => a + c.usd, 0),
      unclear: Math.max(0, scores.reduce((a, s) => a + s.judgeUnclear, 0) - judgeErrors),
      errors: judgeErrors,
    },
    fixtures: scores,
  };
  writeJson(join(dir, "score.json"), score);
  writeFileSync(join(dir, "report.md"), renderReport(meta, score, fixtures, outputs));
  if (judgeErrors) options.log?.(`warning: ${judgeErrors} judge calls failed; those pairs count as misses`);
  const first = score.repeats[0];
  const draftLine =
    (first?.drafts ? `, draft recall ${first.drafts.recall.rate.toFixed(3)} at ${first.drafts.perPr.toFixed(1)} drafts/PR` : "") +
    (first?.gatedDrafts ? `, after gates ${first.gatedDrafts.recall.rate.toFixed(3)} at ${first.gatedDrafts.perPr.toFixed(1)}/PR` : "");
  options.log?.(`scored ${scores.length} replays: recall ${(first?.recall.rate ?? 0).toFixed(3)}, mustNotPost hits ${first?.mustNotPost.hit ?? 0}${draftLine}`);
  return score;
}
