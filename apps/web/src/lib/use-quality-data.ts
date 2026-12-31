import { ROUTERPLUS_MODEL } from "@freecorps/prunae-core";
import { makeFunctionReference } from "@freecorps/ember-client";
import { createContext, useContext } from "react";
import type { Severity } from "@/components/reviews/types";

/* -------------------------------------------------------------------------------------------------------------------
 * Quality Lab (`quality:*`, per-org shard)
 *
 * Two instruments that keep the reviewer honest:
 *  - Paired A/B backtests: the same R2-archived PR fixtures reviewed by two configurations (model, reasoning, prompt
 *    revision), scored against each fixture's labelled ground truth. Pairing matters: both arms see identical diffs,
 *    so a delta is the configuration's, not the sample's.
 *  - Peer recall: issues raised by peer review bots and fixed by post-merge bugfix commits, checked against what
 *    Prunae said on the same PR. Misses become positive rule proposals (`learnedRules`, source `peer-recall`).
 * ----------------------------------------------------------------------------------------------------------------- */

export type BacktestStatus = "queued" | "running" | "completed" | "failed";
export type ArmId = "a" | "b";
export type ReasoningEffort = "none" | "low" | "medium" | "high";

export interface BacktestConfig {
  /** Short display name (`Baseline`, `Candidate`). */
  label: string;
  model: string;
  reasoning: ReasoningEffort;
  /** Prompt / pipeline revision the arm ran with (`prompts@2026.12`). */
  promptRevision: string;
  pipeline?: "single" | "staged";
}

/** One arm's aggregate over every fixture of the run. */
export interface ArmScore {
  precision: number;
  recall: number;
  f1: number;
  /** Findings this arm posted that match a labelled issue. */
  truePositives: number;
  /** Findings this arm posted that match no labelled issue. */
  falsePositives: number;
  /** Labelled issues this arm missed. */
  falseNegatives: number;
  latencyP50Ms: number;
  latencyP90Ms: number;
  usd: number;
  planCredits: number;
}

/** Per-fixture outcome for one arm. */
export interface FixtureArmResult {
  found: number;
  matched: number;
  latencyMs: number;
  usd: number;
}

/** An archived PR snapshot (diff + repository files) in R2, with its labelled ground truth. */
export interface BacktestFixture {
  id: string;
  repoFullName: string;
  prNumber: number;
  title: string;
  /** `EMBER_FILES` key of the archived bundle. */
  r2Key: string;
  sizeBytes: number;
  /** Labelled issues in this PR (reviewer-confirmed or fixed after merge). */
  groundTruth: number;
  a?: FixtureArmResult;
  b?: FixtureArmResult;
}

/**
 * How a finding moved between the arms. `matched`: both arms raised it. `new`: only B. `dropped`: only A.
 * `truth` says whether it matches a labelled issue (`tp`) or not (`fp`).
 */
export type DiffKind = "matched" | "new" | "dropped";
export type DiffTruth = "tp" | "fp";

export interface FindingDiffRow {
  id: string;
  fixtureId: string;
  kind: DiffKind;
  truth: DiffTruth;
  severity: Severity;
  path: string;
  line: number;
  title: string;
}

export interface BacktestRun {
  id: string;
  /** `bt-0142`. */
  name: string;
  status: BacktestStatus;
  createdAt: number;
  completedAt?: number;
  /** Fixtures scored so far, of `total`. */
  progress: { done: number; total: number };
  configA: BacktestConfig;
  configB: BacktestConfig;
  /** Present once at least one fixture is scored. */
  scoreA?: ArmScore;
  scoreB?: ArmScore;
  fixtures: BacktestFixture[];
  diff: FindingDiffRow[];
  error?: string;
}

/* Peer recall ------------------------------------------------------------------------------------------------------ */

export type PeerSourceKind = "bot" | "bugfix";

export interface PeerSourceRow {
  id: string;
  label: string;
  kind: PeerSourceKind;
  /** Distinct issues this source raised (bot comments that were acted on, or bugs fixed after merge). */
  issues: number;
  /** Of those, how many Prunae also raised on the same PR. */
  recalledByPrunae: number;
  /** Issues Prunae raised (and were confirmed) that this source missed on the same PRs. */
  prunaeOnly: number;
}

export interface PeerMiss {
  id: string;
  sourceId: string;
  repoFullName: string;
  prNumber: number;
  path: string;
  line: number;
  severity: Severity;
  summary: string;
  /** The rule proposal this miss contributed to, when one exists. */
  proposalId?: string;
}

export type ProposalStatus = "pending" | "approved" | "rejected";

/** A positive rule mined from misses: "flag X in Y", waiting for a human in Rules. */
export interface RuleProposalRow {
  id: string;
  rule: string;
  pathGlob?: string;
  repoFullName?: string;
  /** Misses that support it. */
  evidence: number;
  /** Recall the rule would have added over the window, as a share of all issues. */
  projectedRecallGain: number;
  status: ProposalStatus;
}

export interface PeerRecallReport {
  /** `Last 30 days · 214 merged PRs`. */
  windowLabel: string;
  generatedAt: number;
  sources: PeerSourceRow[];
  misses: PeerMiss[];
  proposals: RuleProposalRow[];
}

/* -------------------------------------------------------------------------------------------------------------------
 * Regression memory (`regressions:*`)
 * ----------------------------------------------------------------------------------------------------------------- */

/** A merged pull request that a later commit reverted or fixed, waiting for a person to confirm the bug. */
export interface RegressionCorrection {
  reviewId: string;
  repoFullName: string;
  prNumber: number;
  prTitle: string;
  fixSha: string;
  fixKind: "revert" | "fix";
  dismissible: boolean;
}

/** A block of code a correction changed. */
export interface CorrectionChange {
  path: string;
  change: "added" | "removed";
  line: number;
  endLine: number;
  code: string;
}

export interface CorrectionDetail {
  changes: CorrectionChange[];
  total: number;
  tests: string[];
}

export interface RegressionMemory extends CorrectionChange {
  id: string;
  repoFullName: string;
  prNumber: number;
  fixSha: string;
  fixKind: "revert" | "fix";
  symbol: string;
  condition: string;
  testPath?: string;
  /** Pull requests that touched the remembered lines, and how many of them brought the bug back. */
  checks: number;
  alerts: number;
  status: "active" | "archived";
  createdAt: number;
}

export interface RegressionReport {
  /** Whether any repository records regressions. */
  enabled: boolean;
  corrections: RegressionCorrection[];
  memories: RegressionMemory[];
}

/** One correction of a pull request, which can have several. */
export type CorrectionRef = Pick<RegressionCorrection, "reviewId" | "fixSha">;

export interface RecordRegressionArgs extends CorrectionRef {
  path: string;
  change: "added" | "removed";
  line: number;
  condition: string;
  testPath?: string;
}

export type ActionOutcome<T = null> = { ok: true; value: T } | { ok: false; error: string };

export interface RegressionActions {
  inspect: (correction: CorrectionRef) => Promise<ActionOutcome<CorrectionDetail>>;
  record: (args: RecordRegressionArgs) => Promise<ActionOutcome<string>>;
  dismiss: (correction: CorrectionRef) => Promise<ActionOutcome>;
  setArchived: (memoryId: string, archived: boolean) => Promise<ActionOutcome>;
  remove: (memoryId: string) => Promise<ActionOutcome>;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Live Ember function references
 * ----------------------------------------------------------------------------------------------------------------- */

export type LiveBacktestDoc = Omit<BacktestRun, "id"> & { _id: string };

export interface StartBacktestArgs {
  configA: BacktestConfig;
  configB: BacktestConfig;
  /** R2 keys of the fixtures to replay; empty means the org's default fixture set. */
  fixtureKeys: string[];
}

export const QUALITY_REFS = {
  listBacktests: makeFunctionReference<"query", Record<string, never>, LiveBacktestDoc[]>("quality:listBacktests"),
  listPeerRecall: makeFunctionReference<"query", Record<string, never>, PeerRecallReport | null>(
    "quality:listPeerRecall",
  ),
  startBacktest: makeFunctionReference<"mutation", StartBacktestArgs, string>("quality:startBacktest"),
  listRegressions: makeFunctionReference<"query", Record<string, never>, RegressionReport>("regressions:list"),
  inspectCorrection: makeFunctionReference<"action", CorrectionRef, CorrectionDetail>("regressions:inspect"),
  recordRegression: makeFunctionReference<"action", RecordRegressionArgs, string>("regressions:record"),
  dismissCorrection: makeFunctionReference<"mutation", CorrectionRef, null>("quality:dismissCorrection"),
  archiveRegression: makeFunctionReference<"mutation", { memoryId: string; archived: boolean }, null>(
    "regressions:setArchived",
  ),
  removeRegression: makeFunctionReference<"mutation", { memoryId: string }, null>("regressions:remove"),
} as const;

export function toBacktestRun({ _id, ...doc }: LiveBacktestDoc): BacktestRun {
  return { id: _id, ...doc };
}

/* -------------------------------------------------------------------------------------------------------------------
 * Scoring
 * ----------------------------------------------------------------------------------------------------------------- */

/** Precision, recall and F1 from raw counts; zero (never NaN) when a denominator is empty. */
export function scoreCounts(tp: number, fp: number, fn: number): Pick<ArmScore, "precision" | "recall" | "f1"> {
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return { precision, recall, f1 };
}

/** Nearest-rank percentile (`p` in 0–100) of a list of numbers; 0 for an empty list. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)] ?? 0;
}

export type DiffMatrix = Record<DiffKind, Record<DiffTruth, number>>;

/** Counts of matched / new / dropped findings, split by whether they hit a labelled issue. */
export function diffMatrix(rows: readonly Pick<FindingDiffRow, "kind" | "truth">[]): DiffMatrix {
  const matrix: DiffMatrix = {
    matched: { tp: 0, fp: 0 },
    new: { tp: 0, fp: 0 },
    dropped: { tp: 0, fp: 0 },
  };
  for (const row of rows) matrix[row.kind][row.truth] += 1;
  return matrix;
}

/** Share of a source's issues Prunae also raised; null before the source raised anything. */
export function peerRecall(row: Pick<PeerSourceRow, "issues" | "recalledByPrunae">): number | null {
  return row.issues > 0 ? row.recalledByPrunae / row.issues : null;
}

/** Recall over every source together (issues are distinct per source). */
export function overallPeerRecall(rows: readonly PeerSourceRow[]): number | null {
  const issues = rows.reduce((sum, r) => sum + r.issues, 0);
  const recalled = rows.reduce((sum, r) => sum + r.recalledByPrunae, 0);
  return issues > 0 ? recalled / issues : null;
}

/** Direction in which a metric improves. */
export type Better = "higher" | "lower";

/** `improved`, `regressed` or `flat` for B relative to A; a relative change under `epsilon` reads as flat. */
export function compareArms(a: number, b: number, better: Better, epsilon = 0.005): "improved" | "regressed" | "flat" {
  const scale = Math.max(Math.abs(a), Math.abs(b), 1e-9);
  const relative = (b - a) / scale;
  if (Math.abs(relative) < epsilon) return "flat";
  const up = relative > 0;
  return up === (better === "higher") ? "improved" : "regressed";
}

/* -------------------------------------------------------------------------------------------------------------------
 * Formatting
 * ----------------------------------------------------------------------------------------------------------------- */

/** `0.842` → `84.2%`. */
export function formatRatio(value: number, digits = 1): string {
  return `${(value * 100).toFixed(digits)}%`;
}

/** Signed percentage-point delta: `+3.1 pp`, `−0.4 pp`. */
export function formatPointDelta(a: number, b: number): string {
  const pp = (b - a) * 100;
  const sign = pp > 0 ? "+" : pp < 0 ? "−" : "±";
  return `${sign}${Math.abs(pp).toFixed(1)} pp`;
}

/** Signed relative delta: `+12%`, `−8%`. */
export function formatRelativeDelta(a: number, b: number): string {
  if (a === 0) return b === 0 ? "±0%" : "new";
  const rel = ((b - a) / Math.abs(a)) * 100;
  const sign = rel > 0 ? "+" : rel < 0 ? "−" : "±";
  return `${sign}${Math.abs(rel).toFixed(Math.abs(rel) < 10 ? 1 : 0)}%`;
}

/** `840ms`, `12.4s`, `2m 05s`. */
export function formatLatency(ms: number): string {
  // Round before choosing the unit, so nothing reads as `1000ms`, `60.0s` or `1m 60s`.
  if (Math.round(ms) < 1000) return `${Math.round(ms)}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** `412 KB`, `1.8 MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/* -------------------------------------------------------------------------------------------------------------------
 * Context
 * ----------------------------------------------------------------------------------------------------------------- */

export type QualityOutcome = { ok: true; runId: string } | { ok: false; error: string };

export interface QualityDataValue {
  mode: "live" | "preview";
  loading: boolean;
  /** Set when the live API has no `quality:*` functions yet, or refused a query. */
  error: string | null;
  /** Newest first. */
  backtests: BacktestRun[];
  peerRecall: PeerRecallReport | null;
  /** Fixtures the org can replay (the union of every run's fixtures, newest first). */
  fixtureLibrary: BacktestFixture[];
  startBacktest: (args: StartBacktestArgs) => Promise<QualityOutcome>;
  regressions: RegressionReport | null;
  /** Why `regressions` could not load; the other sections do not depend on it. */
  regressionsError: string | null;
  regressionActions: RegressionActions;
}

export const QualityDataContext = createContext<QualityDataValue | null>(null);

/** Backtests and peer recall of the active org: live Ember subscriptions, or the preview workspace's data. */
export function useQualityData(): QualityDataValue {
  const ctx = useContext(QualityDataContext);
  if (!ctx) throw new Error("useQualityData must be used inside <QualityDataProvider>");
  return ctx;
}

/** Models offered for backtest arms (any configured endpoint's model can be typed in live mode). */
export const BACKTEST_MODELS = [
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-eco",
  "deepseek-v4.1-flash-1214",
  "deepseek-v4.1-flash-eco-1214",
  "claude-sonnet-5-5",
  "claude-opus-5-5",
  "claude-haiku-5-5",
  ROUTERPLUS_MODEL,
] as const;

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high"];
