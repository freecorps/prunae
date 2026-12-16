/**
 * Quality Lab scoring (Epic 7: freecorps/prunae#25, #26).
 *
 * Two instruments keep the reviewer honest, and both reduce to the same question: does a finding Prunae raised
 * describe the same defect as a reference finding (a labelled ground-truth issue, a peer bot's comment that was acted
 * on, a post-merge bugfix hunk)?
 *
 * - `matchFindings`: a deterministic one-to-one matcher. Two findings can match only on the same normalized path,
 *   within `lineTolerance` lines of each other, and when they agree on category or share enough significant words.
 *   Eligible pairs are taken greedily by score (proximity, wording, category) with stable tie-breakers, so the same
 *   input always yields the same matching.
 * - `computePairedBacktestScorecard`: two configurations replayed over the same fixtures, scored against each
 *   fixture's ground truth: per-arm precision / recall / F1 / latency / cost, plus the paired movement of findings
 *   (`matched`, `new` in B, `dropped` from A) split by whether they hit a labelled issue.
 * - `scorePeerRecall`: Prunae's findings on a PR against the peer issues that led to a code change; the unmatched ones
 *   are genuine misses, attributed to their source and severity.
 *
 * Pure and runtime-agnostic: no I/O, no clocks, no randomness.
 */
import { normalizeCategory, normalizeFindingPathKey, severityRank } from "./grouping.ts";
import { SEVERITIES, type Severity } from "./types.ts";

// ---------------------------------------------------------------------------------------------------------------
// Finding matcher
// ---------------------------------------------------------------------------------------------------------------

/** The fields the matcher reads; callers pass richer objects through unchanged. */
export interface QualityFinding {
  id?: string;
  path: string;
  line: number;
  endLine?: number;
  category?: string;
  title?: string;
  /** Body or summary text; only its first `MATCH_TEXT_LIMIT` characters are read. */
  body?: string;
  severity?: Severity;
}

export interface MatchOptions {
  /** Line ranges at most this many lines apart are close enough. Default 5. */
  lineTolerance?: number;
  /** Share of the smaller finding's significant words the other must contain when categories differ. Default 0.2. */
  minTokenOverlap?: number;
}

export interface FindingMatch<P, R> {
  predicted: P;
  reference: R;
  predictedIndex: number;
  referenceIndex: number;
  /** 0..1: proximity, wording and category combined. */
  score: number;
  lineDistance: number;
  tokenOverlap: number;
  sameCategory: boolean;
}

export interface MatchResult<P, R> {
  /** One-to-one pairs, in reference order. */
  matched: FindingMatch<P, R>[];
  /** Reference findings nobody predicted (false negatives), in input order. */
  missed: R[];
  /** Predicted findings that match no reference (unmatched / false positives), in input order. */
  extra: P[];
}

export const DEFAULT_MATCH_LINE_TOLERANCE = 5;
export const DEFAULT_MIN_TOKEN_OVERLAP = 0.2;
const MATCH_TEXT_LIMIT = 600;

const MATCH_STOPWORDS = new Set([
  "the", "and", "for", "are", "but", "not", "you", "this", "that", "with", "from", "have", "has", "was", "were", "will",
  "would", "could", "should", "can", "may", "might", "when", "then", "than", "there", "here", "into", "onto", "its",
  "it's", "also", "any", "all", "some", "only", "just", "use", "used", "using", "line", "lines", "code", "file",
  "please", "consider", "maybe", "which", "what", "where", "while", "does", "doesn", "don", "isn", "aren", "been",
  "being", "because", "if", "else", "about", "after", "before", "same", "other", "more", "less", "very", "one", "two",
  "need", "needs", "make", "makes", "change", "changes", "instead", "issue", "problem", "potential", "possible",
]);

/** Significant lowercase words of a text: identifiers split on camelCase and `_`, stopwords and short words removed. */
export function significantTokens(text: string): Set<string> {
  const words = text
    .slice(0, MATCH_TEXT_LIMIT * 2)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  const out = new Set<string>();
  for (const word of words) {
    if (word.length < 3 || MATCH_STOPWORDS.has(word) || /^\d+$/.test(word)) continue;
    // A light plural fold so `tokens` and `token` agree.
    out.add(word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);
  }
  return out;
}

function findingText(f: QualityFinding): string {
  return `${f.title ?? ""} ${(f.body ?? "").slice(0, MATCH_TEXT_LIMIT)}`;
}

/** Overlap coefficient of two token sets (shared / smaller size), 0 when either is empty. */
export function tokenOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) if (large.has(t)) shared += 1;
  return shared / small.size;
}

function rangeOf(f: QualityFinding): [number, number] {
  const start = Number.isFinite(f.line) ? f.line : 0;
  const end = f.endLine !== undefined && f.endLine > start ? f.endLine : start;
  return [start, end];
}

/** Lines between two ranges (0 when they overlap). */
export function lineDistance(a: QualityFinding, b: QualityFinding): number {
  const [as, ae] = rangeOf(a);
  const [bs, be] = rangeOf(b);
  if (as > be) return as - be;
  if (bs > ae) return bs - ae;
  return 0;
}

/**
 * Matches predicted findings to reference findings one-to-one.
 *
 * A pair is eligible when both sit on the same normalized path, within `lineTolerance` lines, and either share a
 * (non-empty) category or overlap on at least `minTokenOverlap` of their significant words. Eligible pairs are taken
 * by descending score, ties broken by reference then predicted input order.
 */
export function matchFindings<P extends QualityFinding, R extends QualityFinding>(
  predicted: readonly P[],
  reference: readonly R[],
  options: MatchOptions = {},
): MatchResult<P, R> {
  const tolerance = Math.max(0, options.lineTolerance ?? DEFAULT_MATCH_LINE_TOLERANCE);
  const minOverlap = Math.max(0, options.minTokenOverlap ?? DEFAULT_MIN_TOKEN_OVERLAP);
  const pTokens = predicted.map((p) => significantTokens(findingText(p)));
  const rTokens = reference.map((r) => significantTokens(findingText(r)));
  const pPaths = predicted.map((p) => normalizeFindingPathKey(p.path));
  const rPaths = reference.map((r) => normalizeFindingPathKey(r.path));

  const candidates: FindingMatch<P, R>[] = [];
  reference.forEach((r, ri) => {
    predicted.forEach((p, pi) => {
      if (pPaths[pi] !== rPaths[ri]) return;
      const distance = lineDistance(p, r);
      if (distance > tolerance) return;
      const overlap = tokenOverlap(pTokens[pi]!, rTokens[ri]!);
      const pc = p.category ? normalizeCategory(p.category) : "";
      const rc = r.category ? normalizeCategory(r.category) : "";
      const sameCategory = pc !== "" && pc === rc;
      if (!sameCategory && overlap < minOverlap) return;
      const proximity = 1 - distance / (tolerance + 1);
      const score = 0.5 * proximity + 0.4 * overlap + (sameCategory ? 0.1 : 0);
      candidates.push({ predicted: p, reference: r, predictedIndex: pi, referenceIndex: ri, score, lineDistance: distance, tokenOverlap: overlap, sameCategory });
    });
  });
  candidates.sort((a, b) => b.score - a.score || a.referenceIndex - b.referenceIndex || a.predictedIndex - b.predictedIndex);

  const usedP = new Set<number>();
  const usedR = new Set<number>();
  const matched: FindingMatch<P, R>[] = [];
  for (const c of candidates) {
    if (usedP.has(c.predictedIndex) || usedR.has(c.referenceIndex)) continue;
    usedP.add(c.predictedIndex);
    usedR.add(c.referenceIndex);
    matched.push(c);
  }
  matched.sort((a, b) => a.referenceIndex - b.referenceIndex);
  return {
    matched,
    missed: reference.filter((_, i) => !usedR.has(i)),
    extra: predicted.filter((_, i) => !usedP.has(i)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------------------------------------------

export interface PrecisionRecallF1 {
  precision: number;
  recall: number;
  f1: number;
}

/** Precision, recall and F1 from raw counts; 0 (never NaN) when a denominator is empty. */
export function computePrecisionRecallF1(tp: number, fp: number, fn: number): PrecisionRecallF1 {
  const t = Math.max(0, tp);
  const p = Math.max(0, fp);
  const n = Math.max(0, fn);
  const precision = t + p > 0 ? t / (t + p) : 0;
  const recall = t + n > 0 ? t / (t + n) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return { precision, recall, f1 };
}

/** Nearest-rank percentile (`p` in 0–100); 0 for an empty list. */
export function percentileOf(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((x, y) => x - y);
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)] ?? 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Paired A/B backtest scorecard
// ---------------------------------------------------------------------------------------------------------------

export type BacktestArm = "a" | "b";

/** One arm's replay of one fixture. */
export interface BacktestArmFixtureRun {
  fixtureId: string;
  findings: QualityFinding[];
  latencyMs: number;
  usd: number;
  planCredits: number;
  /** A failed replay: the fixture is left out of the paired comparison. */
  error?: string;
}

export interface BacktestArmInput {
  label?: string;
  fixtures: readonly BacktestArmFixtureRun[];
}

/** Labelled issues of each fixture. */
export type BacktestGroundTruth = Readonly<Record<string, readonly QualityFinding[]>>;

export interface ArmScorecard extends PrecisionRecallF1 {
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  latencyP50Ms: number;
  latencyP90Ms: number;
  usd: number;
  planCredits: number;
}

export interface FixtureArmSummary {
  found: number;
  matched: number;
  latencyMs: number;
  usd: number;
}

export interface FixtureScore {
  fixtureId: string;
  groundTruth: number;
  a?: FixtureArmSummary;
  b?: FixtureArmSummary;
  /** Present when the fixture was left out of the comparison. */
  skipped?: string;
}

export type BacktestDiffKind = "matched" | "new" | "dropped";
export type BacktestDiffTruth = "tp" | "fp";

export interface BacktestDiffRow {
  id: string;
  fixtureId: string;
  kind: BacktestDiffKind;
  truth: BacktestDiffTruth;
  severity: Severity;
  path: string;
  line: number;
  title: string;
}

export type BacktestDiffMatrix = Record<BacktestDiffKind, Record<BacktestDiffTruth, number>>;

export interface BacktestDeltas {
  /** B − A, in ratio units (0.031 = +3.1 pp). */
  precision: number;
  recall: number;
  f1: number;
  latencyP50Ms: number;
  latencyP90Ms: number;
  usd: number;
  planCredits: number;
  /** Finding movement between the arms, split by ground truth. */
  matrix: BacktestDiffMatrix;
}

export interface PairedBacktestScorecard {
  fixturesPaired: number;
  fixturesSkipped: number;
  a: ArmScorecard;
  b: ArmScorecard;
  deltas: BacktestDeltas;
  fixtures: FixtureScore[];
  diff: BacktestDiffRow[];
  verdict: string;
}

export interface PairedScorecardOptions extends MatchOptions {
  labelA?: string;
  labelB?: string;
}

function emptyMatrix(): BacktestDiffMatrix {
  return { matched: { tp: 0, fp: 0 }, new: { tp: 0, fp: 0 }, dropped: { tp: 0, fp: 0 } };
}

function safeNumber(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

function severityOf(f: QualityFinding): Severity {
  return f.severity !== undefined && (SEVERITIES as readonly string[]).includes(f.severity) ? f.severity : "medium";
}

function titleOf(f: QualityFinding): string {
  const title = (f.title ?? f.body ?? "").replace(/\s+/g, " ").trim();
  return title.length > 160 ? `${title.slice(0, 159)}…` : title || "(untitled finding)";
}

interface ArmTally {
  tp: number;
  fp: number;
  fn: number;
  latencies: number[];
  usd: number;
  planCredits: number;
}

function tallyToScore(t: ArmTally): ArmScorecard {
  return {
    ...computePrecisionRecallF1(t.tp, t.fp, t.fn),
    truePositives: t.tp,
    falsePositives: t.fp,
    falseNegatives: t.fn,
    latencyP50Ms: percentileOf(t.latencies, 50),
    latencyP90Ms: percentileOf(t.latencies, 90),
    usd: t.usd,
    planCredits: t.planCredits,
  };
}

function pp(delta: number): string {
  const value = delta * 100;
  const sign = value > 0.05 ? "+" : value < -0.05 ? "−" : "±";
  return `${sign}${Math.abs(value).toFixed(1)} pp`;
}

function relative(a: number, b: number): string {
  if (a === 0) return b === 0 ? "±0%" : "+∞%";
  const rel = ((b - a) / Math.abs(a)) * 100;
  const sign = rel > 0.5 ? "+" : rel < -0.5 ? "−" : "±";
  return `${sign}${Math.abs(rel).toFixed(0)}%`;
}

/** One line: which arm wins on F1, by how much, and what it cost. */
export function backtestVerdict(score: Omit<PairedBacktestScorecard, "verdict">, labels: { a?: string; b?: string } = {}): string {
  const a = labels.a ?? "A";
  const b = labels.b ?? "B";
  if (score.fixturesPaired === 0) return `No fixture was replayed by both ${a} and ${b}; nothing to compare.`;
  const d = score.deltas;
  const lead =
    d.f1 > 0.005
      ? `${b} beats ${a} on F1 (${pp(d.f1)})`
      : d.f1 < -0.005
        ? `${b} regresses vs ${a} on F1 (${pp(d.f1)})`
        : `${b} matches ${a} on F1 (${pp(d.f1)})`;
  const newTp = d.matrix.new.tp;
  const droppedTp = d.matrix.dropped.tp;
  return (
    `${lead}: precision ${pp(d.precision)}, recall ${pp(d.recall)}; ` +
    `${newTp} new true positive${newTp === 1 ? "" : "s"}, ${droppedTp} dropped; ` +
    `cost ${relative(score.a.usd, score.b.usd)}, p50 latency ${relative(score.a.latencyP50Ms, score.b.latencyP50Ms)} ` +
    `over ${score.fixturesPaired} fixture${score.fixturesPaired === 1 ? "" : "s"}.`
  );
}

/**
 * Scores two arms replayed over the same fixtures. Only fixtures both arms replayed without error are compared (the
 * pairing is what makes a delta the configuration's and not the sample's); the rest are listed as `skipped`.
 */
export function computePairedBacktestScorecard(
  armA: BacktestArmInput,
  armB: BacktestArmInput,
  groundTruth: BacktestGroundTruth,
  options: PairedScorecardOptions = {},
): PairedBacktestScorecard {
  const runsA = new Map(armA.fixtures.map((f) => [f.fixtureId, f]));
  const runsB = new Map(armB.fixtures.map((f) => [f.fixtureId, f]));
  const fixtureIds: string[] = [];
  for (const id of [...armA.fixtures.map((f) => f.fixtureId), ...armB.fixtures.map((f) => f.fixtureId), ...Object.keys(groundTruth)]) {
    if (!fixtureIds.includes(id)) fixtureIds.push(id);
  }

  const tallyA: ArmTally = { tp: 0, fp: 0, fn: 0, latencies: [], usd: 0, planCredits: 0 };
  const tallyB: ArmTally = { tp: 0, fp: 0, fn: 0, latencies: [], usd: 0, planCredits: 0 };
  const matrix = emptyMatrix();
  const fixtures: FixtureScore[] = [];
  const diff: BacktestDiffRow[] = [];
  let paired = 0;

  const scoreArm = (run: BacktestArmFixtureRun, truth: readonly QualityFinding[], tally: ArmTally) => {
    const result = matchFindings(run.findings, truth, options);
    const hits = new Set(result.matched.map((m) => m.predictedIndex));
    tally.tp += result.matched.length;
    tally.fp += result.extra.length;
    tally.fn += result.missed.length;
    tally.latencies.push(safeNumber(run.latencyMs));
    tally.usd += safeNumber(run.usd);
    tally.planCredits += safeNumber(run.planCredits);
    const summary: FixtureArmSummary = { found: run.findings.length, matched: result.matched.length, latencyMs: safeNumber(run.latencyMs), usd: safeNumber(run.usd) };
    return { hits, summary };
  };

  for (const fixtureId of fixtureIds) {
    const truth = groundTruth[fixtureId] ?? [];
    const runA = runsA.get(fixtureId);
    const runB = runsB.get(fixtureId);
    const score: FixtureScore = { fixtureId, groundTruth: truth.length };
    const missing = !runA ? "not replayed by A" : !runB ? "not replayed by B" : runA.error !== undefined ? `A failed: ${runA.error}` : runB.error !== undefined ? `B failed: ${runB.error}` : null;
    if (missing !== null || !runA || !runB) {
      // The pair is ineligible for accuracy/latency comparisons, but both attempts incurred spend.
      for (const [run, tally] of [[runA, tallyA], [runB, tallyB]] as const) {
        if (!run) continue;
        tally.usd += safeNumber(run.usd);
        tally.planCredits += safeNumber(run.planCredits);
      }
      score.skipped = missing ?? "not replayed";
      if (runA?.error !== undefined) score.a = { found: 0, matched: 0, latencyMs: safeNumber(runA.latencyMs), usd: safeNumber(runA.usd) };
      if (runB?.error !== undefined) score.b = { found: 0, matched: 0, latencyMs: safeNumber(runB.latencyMs), usd: safeNumber(runB.usd) };
      if (runA && runA.error === undefined) score.a = { found: runA.findings.length, matched: matchFindings(runA.findings, truth, options).matched.length, latencyMs: safeNumber(runA.latencyMs), usd: safeNumber(runA.usd) };
      if (runB && runB.error === undefined) score.b = { found: runB.findings.length, matched: matchFindings(runB.findings, truth, options).matched.length, latencyMs: safeNumber(runB.latencyMs), usd: safeNumber(runB.usd) };
      fixtures.push(score);
      continue;
    }
    paired += 1;
    const scoredA = scoreArm(runA, truth, tallyA);
    const scoredB = scoreArm(runB, truth, tallyB);
    score.a = scoredA.summary;
    score.b = scoredB.summary;
    fixtures.push(score);

    // How findings moved between the arms: A is the predicted side, B the reference side.
    const movement = matchFindings(runA.findings, runB.findings, options);
    const row = (kind: BacktestDiffKind, f: QualityFinding, tp: boolean, n: number): BacktestDiffRow => ({
      id: `${fixtureId}:${kind}:${n}`,
      fixtureId,
      kind,
      truth: tp ? "tp" : "fp",
      severity: severityOf(f),
      path: normalizeFindingPathKey(f.path),
      line: f.line,
      title: titleOf(f),
    });
    const bIndex = new Map(runB.findings.map((f, i) => [f, i]));
    const aIndex = new Map(runA.findings.map((f, i) => [f, i]));
    movement.matched.forEach((m, n) => {
      // The candidate's (B's) instance decides the truth of a finding both arms raised.
      const tp = scoredB.hits.has(m.referenceIndex);
      matrix.matched[tp ? "tp" : "fp"] += 1;
      diff.push(row("matched", m.reference, tp, n));
    });
    movement.missed.forEach((f, n) => {
      const tp = scoredB.hits.has(bIndex.get(f) ?? -1);
      matrix.new[tp ? "tp" : "fp"] += 1;
      diff.push(row("new", f, tp, n));
    });
    movement.extra.forEach((f, n) => {
      const tp = scoredA.hits.has(aIndex.get(f) ?? -1);
      matrix.dropped[tp ? "tp" : "fp"] += 1;
      diff.push(row("dropped", f, tp, n));
    });
  }

  const a = tallyToScore(tallyA);
  const b = tallyToScore(tallyB);
  const kindOrder: Record<BacktestDiffKind, number> = { new: 0, dropped: 1, matched: 2 };
  diff.sort(
    (x, y) =>
      kindOrder[x.kind] - kindOrder[y.kind] ||
      (x.truth === y.truth ? 0 : x.truth === "tp" ? -1 : 1) ||
      severityRank(y.severity) - severityRank(x.severity) ||
      (x.fixtureId < y.fixtureId ? -1 : x.fixtureId > y.fixtureId ? 1 : 0) ||
      (x.path < y.path ? -1 : x.path > y.path ? 1 : 0) ||
      x.line - y.line ||
      (x.id < y.id ? -1 : 1),
  );
  const base = {
    fixturesPaired: paired,
    fixturesSkipped: fixtures.filter((f) => f.skipped !== undefined).length,
    a,
    b,
    deltas: {
      precision: b.precision - a.precision,
      recall: b.recall - a.recall,
      f1: b.f1 - a.f1,
      latencyP50Ms: b.latencyP50Ms - a.latencyP50Ms,
      latencyP90Ms: b.latencyP90Ms - a.latencyP90Ms,
      usd: b.usd - a.usd,
      planCredits: b.planCredits - a.planCredits,
      matrix,
    },
    fixtures,
    diff,
  };
  const labelA = options.labelA ?? armA.label;
  const labelB = options.labelB ?? armB.label;
  const labels = { ...(labelA !== undefined ? { a: labelA } : {}), ...(labelB !== undefined ? { b: labelB } : {}) };
  return { ...base, verdict: backtestVerdict(base, labels) };
}

// ---------------------------------------------------------------------------------------------------------------
// Peer recall
// ---------------------------------------------------------------------------------------------------------------

/** Where a peer issue came from: a review bot, a human reviewer, or a bugfix commit after merge. */
export type PeerSourceKind = "bot" | "human" | "bugfix";

/** A peer reviewer's comment (or a post-merge bugfix hunk) on a PR Prunae also reviewed. */
export interface PeerComment extends QualityFinding {
  id: string;
  /** Bot or author label (`coderabbitai[bot]`, `octo`, `bugfix`). */
  source: string;
  sourceKind: PeerSourceKind;
  author?: string;
  /** Whether the comment led to a code change; only those count as issues. */
  ledToCodeChange: boolean;
}

export interface PeerMissResult<C extends PeerComment = PeerComment> {
  comment: C;
  source: string;
  sourceKind: PeerSourceKind;
  author?: string;
  severity: Severity;
}

export interface PeerSourceScore {
  source: string;
  kind: PeerSourceKind;
  issues: number;
  recalledByPrunae: number;
  /** Prunae findings on the same PRs that none of this source's issues match. */
  prunaeOnly: number;
  recall: number | null;
}

export interface PeerRecallScore<F extends QualityFinding = QualityFinding, C extends PeerComment = PeerComment> {
  /** Accepted peer issues (comments that led to a code change). */
  issues: number;
  recalled: number;
  /** `recalled / issues`; null before any issue. */
  recall: number | null;
  matched: { comment: C; finding: F; score: number }[];
  misses: PeerMissResult<C>[];
  /** Prunae findings that no accepted peer issue matches. */
  prunaeOnly: F[];
  bySource: PeerSourceScore[];
  /** Comments ignored because they never led to a code change. */
  ignored: number;
}

const SEVERITY_HINTS: readonly [RegExp, Severity][] = [
  [/\b(?:rce|remote code|sql injection|injection|secret|credential|private key|auth(?:entication|orization)? bypass|xss|csrf|ssrf|path traversal)\b/i, "critical"],
  [/\b(?:security|vulnerab\w*|leak\w*|data loss|corrupt\w*|race condition|deadlock|overflow|unsafe)\b/i, "high"],
  [/\b(?:crash\w*|null|undefined|exception|throws?|bug|incorrect|wrong|broken|off[- ]by[- ]one|missing await|unhandled)\b/i, "medium"],
  [/\b(?:nit|typo|style|naming|format\w*|docs?|comment)\b/i, "info"],
];

/** The severity a peer comment states, else one inferred from its wording (`low` when nothing says). */
export function inferPeerSeverity(comment: Pick<PeerComment, "severity" | "title" | "body">): Severity {
  if (comment.severity !== undefined && (SEVERITIES as readonly string[]).includes(comment.severity)) return comment.severity;
  const text = `${comment.title ?? ""} ${comment.body ?? ""}`;
  for (const [pattern, severity] of SEVERITY_HINTS) if (pattern.test(text)) return severity;
  return "low";
}

/**
 * Prunae's findings on one PR against the peer issues on it. Each source is matched independently (two bots raising
 * the same defect both count it as recalled); `matched` / `misses` / the headline recall use the union of sources.
 */
export function scorePeerRecall<F extends QualityFinding, C extends PeerComment>(
  prunaeFindings: readonly F[],
  peerComments: readonly C[],
  options: MatchOptions = {},
): PeerRecallScore<F, C> {
  const accepted = peerComments.filter((c) => c.ledToCodeChange);
  const overall = matchFindings(prunaeFindings, accepted, options);
  const misses: PeerMissResult<C>[] = overall.missed.map((comment) => ({
    comment,
    source: comment.source,
    sourceKind: comment.sourceKind,
    ...(comment.author !== undefined ? { author: comment.author } : {}),
    severity: inferPeerSeverity(comment),
  }));
  misses.sort((x, y) => severityRank(y.severity) - severityRank(x.severity) || accepted.indexOf(x.comment) - accepted.indexOf(y.comment));

  const sources: { source: string; kind: PeerSourceKind }[] = [];
  for (const c of peerComments) {
    if (!sources.some((s) => s.source === c.source && s.kind === c.sourceKind)) sources.push({ source: c.source, kind: c.sourceKind });
  }
  const bySource = sources.map(({ source, kind }): PeerSourceScore => {
    const own = accepted.filter((c) => c.source === source && c.sourceKind === kind);
    const result = matchFindings(prunaeFindings, own, options);
    return {
      source,
      kind,
      issues: own.length,
      recalledByPrunae: result.matched.length,
      prunaeOnly: result.extra.length,
      recall: own.length > 0 ? result.matched.length / own.length : null,
    };
  });

  return {
    issues: accepted.length,
    recalled: overall.matched.length,
    recall: accepted.length > 0 ? overall.matched.length / accepted.length : null,
    matched: overall.matched.map((m) => ({ comment: m.reference, finding: m.predicted, score: m.score })),
    misses,
    prunaeOnly: overall.extra,
    bySource,
    ignored: peerComments.length - accepted.length,
  };
}

/** Monday 00:00 UTC of the week holding `ms`, the bucket of weekly recall scorecards. */
export function weekStartUtc(ms: number): number {
  const day = new Date(ms);
  const midnight = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  const weekday = (day.getUTCDay() + 6) % 7; // Monday = 0
  return midnight - weekday * 86_400_000;
}
