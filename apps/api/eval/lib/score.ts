/**
 * Scoring: Prunae's posted findings against a fixture's labels.
 *
 * A finding and a label are a candidate pair when they sit on the same path within `tolerance` lines (ranges, so
 * overlapping ranges are distance 0). Candidates are visited nearest first (mustFind before mustNotPost on ties) and
 * each is confirmed by the judge; a confirmed pair uses up both sides (one-to-one). Findings left unmatched are
 * "extras": not necessarily wrong — no bot raised them, or nobody decided them.
 *
 * Pure apart from the injected judge, so tests pin it with a stub.
 */
import { lineDistance, normalizeFindingPathKey, type Severity } from "@freecorps/prunae-core";
import type { CallRecord } from "./llm.ts";
import type { EvalLabel, LabelKind, ScoredFixture } from "./types.ts";

export const DEFAULT_LINE_TOLERANCE = 8;

export interface PostedFinding {
  id: string;
  path: string;
  line: number;
  endLine?: number;
  severity: Severity;
  category: string;
  title: string;
  body: string;
  confidence: number;
  critiqueGrade?: string;
}

/** `outputs/<fixture>.r<k>.json`: what one replay of one fixture produced. */
export interface FixtureOutput {
  fixtureId: string;
  repo: string;
  repeat: number;
  status: "ok" | "failed";
  error?: string;
  findings: PostedFinding[];
  notes: string[];
  calls: CallRecord[];
  wallMs: number;
}

/** `true` same defect, `false` different, `null` the judge could not tell (counted as different). */
export type Judge = (label: EvalLabel, finding: PostedFinding) => Promise<boolean | null>;

export interface LabelOutcome {
  labelId: string;
  kind: LabelKind;
  hit: boolean;
  findingId?: string;
  distance?: number;
}

export interface FixtureScore {
  fixtureId: string;
  repo: string;
  repeat: number;
  status: "ok" | "failed";
  error?: string;
  comments: number;
  labels: LabelOutcome[];
  /** Posted findings that matched no label. */
  extras: string[];
  candidates: number;
  judgeCalls: number;
  judgeUnclear: number;
}

export interface ScoreOptions {
  tolerance?: number;
  judge: Judge;
}

export async function scoreFixture(fixture: ScoredFixture, output: FixtureOutput, options: ScoreOptions): Promise<FixtureScore> {
  const tolerance = Math.max(0, options.tolerance ?? DEFAULT_LINE_TOLERANCE);
  const findings = output.status === "ok" ? output.findings : [];
  const pairs: { label: EvalLabel; li: number; finding: PostedFinding; fi: number; distance: number }[] = [];
  fixture.labels.forEach((label, li) => {
    const path = normalizeFindingPathKey(label.path);
    findings.forEach((finding, fi) => {
      if (normalizeFindingPathKey(finding.path) !== path) return;
      const distance = lineDistance(finding, label);
      if (distance <= tolerance) pairs.push({ label, li, finding, fi, distance });
    });
  });
  const kindRank = (k: LabelKind) => (k === "mustFind" ? 0 : 1);
  pairs.sort((a, b) => a.distance - b.distance || kindRank(a.label.kind) - kindRank(b.label.kind) || a.li - b.li || a.fi - b.fi);

  const usedLabel = new Map<number, { finding: PostedFinding; distance: number }>();
  const usedFinding = new Set<number>();
  let judgeCalls = 0;
  let judgeUnclear = 0;
  for (const pair of pairs) {
    if (usedLabel.has(pair.li) || usedFinding.has(pair.fi)) continue;
    judgeCalls++;
    const verdict = await options.judge(pair.label, pair.finding);
    if (verdict === null) judgeUnclear++;
    if (verdict !== true) continue;
    usedLabel.set(pair.li, { finding: pair.finding, distance: pair.distance });
    usedFinding.add(pair.fi);
  }
  return {
    fixtureId: fixture.id,
    repo: fixture.repo,
    repeat: output.repeat,
    status: output.status,
    ...(output.error !== undefined ? { error: output.error } : {}),
    comments: findings.length,
    labels: fixture.labels.map((label, li) => {
      const hit = usedLabel.get(li);
      return hit
        ? { labelId: label.id, kind: label.kind, hit: true, findingId: hit.finding.id, distance: hit.distance }
        : { labelId: label.id, kind: label.kind, hit: false };
    }),
    extras: findings.filter((_, fi) => !usedFinding.has(fi)).map((f) => f.id),
    candidates: pairs.length,
    judgeCalls,
    judgeUnclear,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------------------------------------------

export interface Rate {
  hit: number;
  total: number;
  rate: number;
}

const rate = (hit: number, total: number): Rate => ({ hit, total, rate: total > 0 ? hit / total : 0 });

export interface CostSummary {
  usd: number;
  planCredits: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  calls: number;
  cachedCalls: number;
}

export interface RepeatSummary {
  repeat: number;
  fixtures: number;
  failed: number;
  /** Every mustFind label; a failed fixture's labels count as missed. */
  recall: Rate;
  /** Only labels anchored inside the fixture diff. */
  recallInDiff: Rate;
  /** Only fixtures that completed. */
  recallCompleted: Rate;
  recallByRepo: Record<string, Rate>;
  recallByCategory: Record<string, Rate>;
  /** mustNotPost labels Prunae posted anyway (lower is better). */
  mustNotPost: Rate;
  mustNotPostByRepo: Record<string, Rate>;
  mustNotPostByReason: Record<string, Rate>;
  comments: number;
  commentsPerPr: number;
  extras: number;
  extrasPerPr: number;
  cost: CostSummary;
  usdPerPr: number;
  /** Model time per fixture (sum of call latencies; cached calls report their original latency). */
  latency: { p50Ms: number; p90Ms: number; maxMs: number };
  stages: {
    /** Part outcomes (`one_turn`, `two_turn`, `degraded`, `failed`, …). */
    parts: Record<string, number>;
    callsByStage: Record<string, number>;
    callErrors: number;
    /** Tool calls with arguments that are not valid JSON. */
    invalidToolArgs: number;
    /** Calls that stopped at the output cap. */
    truncatedCalls: number;
    /** Failed fixtures grouped by the stage that stopped them. */
    failures: Record<string, number>;
  };
}

function bump(map: Record<string, Rate>, key: string, hit: boolean): void {
  const r = map[key] ?? { hit: 0, total: 0, rate: 0 };
  r.total++;
  if (hit) r.hit++;
  r.rate = r.hit / r.total;
  map[key] = r;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

/** "Incomplete replay at part 2" → "part"; budget and other errors keep their first words. */
export function failureStage(error: string | undefined): string {
  if (!error) return "unknown";
  const at = /Incomplete replay at (\w+)/.exec(error);
  if (at?.[1]) return at[1];
  if (/budget exhausted|cache miss/i.test(error)) return "eval budget";
  if (/No complete reviewable fixture diff/.test(error)) return "fixture";
  return error.split(/[:.]/, 1)[0]!.slice(0, 40);
}

export function summarizeRepeat(repeat: number, fixtures: readonly ScoredFixture[], outputs: readonly FixtureOutput[], scores: readonly FixtureScore[]): RepeatSummary {
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  let recallHit = 0, recallTotal = 0, inDiffHit = 0, inDiffTotal = 0, completedHit = 0, completedTotal = 0, nHit = 0, nTotal = 0;
  const recallByRepo: Record<string, Rate> = {};
  const recallByCategory: Record<string, Rate> = {};
  const mustNotPostByRepo: Record<string, Rate> = {};
  const mustNotPostByReason: Record<string, Rate> = {};
  let comments = 0;
  let extras = 0;
  for (const score of scores) {
    const fixture = byId.get(score.fixtureId);
    if (!fixture) continue;
    const labels = new Map(fixture.labels.map((l) => [l.id, l]));
    comments += score.comments;
    extras += score.extras.length;
    for (const outcome of score.labels) {
      const label = labels.get(outcome.labelId);
      if (!label) continue;
      if (label.kind === "mustFind") {
        recallTotal++;
        if (outcome.hit) recallHit++;
        if (label.inDiff) {
          inDiffTotal++;
          if (outcome.hit) inDiffHit++;
        }
        if (score.status === "ok") {
          completedTotal++;
          if (outcome.hit) completedHit++;
        }
        bump(recallByRepo, fixture.repo, outcome.hit);
        bump(recallByCategory, label.category, outcome.hit);
      } else if (score.status === "ok") {
        // A failed replay posts nothing, so its mustNotPost labels would read as clean; they stay out of the rate.
        nTotal++;
        if (outcome.hit) nHit++;
        bump(mustNotPostByRepo, fixture.repo, outcome.hit);
        bump(mustNotPostByReason, label.reason ?? "unknown", outcome.hit);
      }
    }
  }
  const cost: CostSummary = { usd: 0, planCredits: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, calls: 0, cachedCalls: 0 };
  const parts: Record<string, number> = {};
  const callsByStage: Record<string, number> = {};
  const failures: Record<string, number> = {};
  const modelMs: number[] = [];
  let callErrors = 0;
  let invalidToolArgs = 0;
  let truncatedCalls = 0;
  for (const output of outputs) {
    let ms = 0;
    for (const call of output.calls) {
      cost.usd += call.usd;
      cost.planCredits += call.planCredits;
      cost.inputTokens += call.usage.inputTokens;
      cost.cachedInputTokens += call.usage.cachedInputTokens;
      cost.outputTokens += call.usage.outputTokens;
      cost.reasoningTokens += call.usage.reasoningTokens;
      cost.calls++;
      if (call.cached) cost.cachedCalls++;
      if (call.error) callErrors++;
      invalidToolArgs += call.invalidToolArgs ?? 0;
      if (call.truncated) truncatedCalls++;
      callsByStage[call.stage] = (callsByStage[call.stage] ?? 0) + 1;
      ms += call.latencyMs;
    }
    modelMs.push(ms);
    for (const note of output.notes) {
      const m = /^part=\d+ path=(\w+)/.exec(note);
      if (m?.[1]) parts[m[1]] = (parts[m[1]] ?? 0) + 1;
    }
    if (output.status === "failed") {
      const stage = failureStage(output.error);
      failures[stage] = (failures[stage] ?? 0) + 1;
    }
  }
  const n = Math.max(1, scores.length);
  return {
    repeat,
    fixtures: scores.length,
    failed: scores.filter((s) => s.status === "failed").length,
    recall: rate(recallHit, recallTotal),
    recallInDiff: rate(inDiffHit, inDiffTotal),
    recallCompleted: rate(completedHit, completedTotal),
    recallByRepo,
    recallByCategory,
    mustNotPost: rate(nHit, nTotal),
    mustNotPostByRepo,
    mustNotPostByReason,
    comments,
    commentsPerPr: comments / n,
    extras,
    extrasPerPr: extras / n,
    cost,
    usdPerPr: cost.usd / n,
    latency: { p50Ms: percentile(modelMs, 50), p90Ms: percentile(modelMs, 90), maxMs: modelMs.length ? Math.max(...modelMs) : 0 },
    stages: { parts, callsByStage, callErrors, invalidToolArgs, truncatedCalls, failures },
  };
}

export interface Spread {
  mean: number;
  stdev: number;
  min: number;
  max: number;
}

export function spread(values: readonly number[]): Spread {
  if (values.length === 0) return { mean: 0, stdev: 0, min: 0, max: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.length > 1 ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / (values.length - 1) : 0;
  return { mean, stdev: Math.sqrt(variance), min: Math.min(...values), max: Math.max(...values) };
}

/** Per label: in how many repeats it was hit. */
export function labelHitCounts(scores: readonly FixtureScore[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const score of scores) {
    for (const l of score.labels) {
      const key = `${score.fixtureId}/${l.labelId}`;
      out[key] = (out[key] ?? 0) + (l.hit ? 1 : 0);
    }
  }
  return out;
}
