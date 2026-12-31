/**
 * Finding deduplication, root-cause grouping and inline-comment capping.
 *
 * Every reviewing stage (review parts, the whole-PR system pass, the security pass) drafts findings on its own, so the
 * same defect often arrives two or three times, and one mistake repeated across files arrives once per location. The
 * publisher posts each defect once:
 *
 * 1. `dedupeFindings`: findings on the same file whose line ranges overlap (or nearly touch) and whose titles say the
 *    same thing collapse into the strongest one (severity, then critique grade, then confidence). With `compareText`,
 *    so do findings on the same lines that propose the same replacement or explain the same failure in other words.
 * 2. `groupFindings`: findings that share a root cause (an explicit `groupKey`, else the same category and normalized
 *    title) become one group; its strongest member is the primary comment and the rest are listed as `Also at`.
 * 3. `partitionForPublishing`: the strongest anchored groups become inline comments up to `maxInlineComments`; the
 *    rest are listed in the review summary so nothing disappears silently.
 *
 * Pure and deterministic: the same input always yields the same groups in the same order.
 */
import { withoutFix } from "./hedging.ts";
import { SEVERITIES, type CritiqueGrade, type Severity } from "./types.ts";

/** The fields grouping reads. Callers pass their own richer finding type through unchanged. */
export interface GroupableFinding {
  /** Stable identity (a row id); also the final tie-breaker. */
  id: string;
  path: string;
  line: number;
  endLine?: number;
  severity: Severity;
  category: string;
  /** 0..1. */
  confidence: number;
  title: string;
  /** The explanation and the replacement code; read only with `compareText`. */
  body?: string;
  suggestion?: string;
  critiqueGrade?: CritiqueGrade;
  /** An explicit root-cause key; findings sharing one are grouped regardless of their titles. */
  groupKey?: string;
}

export const DEFAULT_MAX_INLINE_COMMENTS = 15;
export const DEFAULT_DEDUPE_LINE_GAP = 3;

/** Higher is more important. */
export function severityRank(severity: Severity): number {
  return SEVERITIES.length - SEVERITIES.indexOf(severity);
}

const GRADE_RANK: Readonly<Record<CritiqueGrade, number>> = { proven: 4, likely: 3, unverified: 1, dismissed: 0 };

/** Higher is stronger; an ungraded finding sits between `likely` and `unverified`. */
export function gradeRank(grade: CritiqueGrade | undefined): number {
  return grade === undefined ? 2 : GRADE_RANK[grade];
}

/** Sort comparator: strongest first (severity, grade, confidence), then by location and id for determinism. */
export function compareFindings(a: GroupableFinding, b: GroupableFinding): number {
  return (
    severityRank(b.severity) - severityRank(a.severity) ||
    gradeRank(b.critiqueGrade) - gradeRank(a.critiqueGrade) ||
    b.confidence - a.confidence ||
    (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
    a.line - b.line ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/** `./src/a.ts` and `/src/a.ts` as `src/a.ts`. `a/` and `b/` stay: a repository may have folders of those names. */
export function normalizeFindingPathKey(path: string): string {
  return path.trim().replace(/^\.?\/+/, "");
}

export function normalizeCategory(category: string): string {
  return category.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

/**
 * A title reduced to its wording: lowercased; line references, code spans, quoted literals, call expressions and
 * numbers removed; punctuation collapsed.
 * "Missing `await` on `saveUser()` at line 12" and "Missing await on saveOrder() at line 40" share one.
 * Letters of every script count. A title with no wording left stands for itself, or all such titles would be equal.
 */
export function normalizeTitle(title: string): string {
  const wording = title
    .toLowerCase()
    .replace(/\b(?:at |on |in )?lines? \d+(?:\s*[-–]\s*\d+)?/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/"[^"]*"|'[^']*'/g, " ")
    .replace(/[a-z_$][\w$.]*\([^)]*\)/g, " ")
    .replace(/\b0x[0-9a-f]+\b|\d+/g, " ")
    .replace(/[^\p{L}\p{M}]+/gu, " ")
    .trim();
  return wording !== "" ? wording : title.trim().toLowerCase().replace(/\s+/g, " ");
}

const STOPWORDS = new Set([
  "a", "an", "the", "of", "on", "in", "at", "to", "for", "is", "are", "be", "and", "or", "not", "no", "with", "by",
  "from", "when", "this", "that", "it", "its", "can", "may", "line", "lines",
]);

function titleTokens(title: string): Set<string> {
  return new Set(normalizeTitle(title).split(" ").filter((t) => t.length > 1 && !STOPWORDS.has(t)));
}

/** Jaccard similarity of two titles' significant words (0..1). */
export function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 && tb.size === 0) return normalizeTitle(a) === normalizeTitle(b) ? 1 : 0;
  return jaccard(ta, tb);
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

function rangeOf(f: GroupableFinding): [number, number] {
  const end = f.endLine !== undefined && f.endLine > f.line ? f.endLine : f.line;
  return [f.line, end];
}

export interface DedupeOptions {
  /** Ranges at most this many lines apart count as touching. Default 3. */
  lineGap?: number;
  /** Titles at least this similar are the same defect regardless of category. Default 0.5. */
  titleThreshold?: number;
  /** Titles at least this similar are the same defect when the categories also match. Default 0.25. */
  sameCategoryThreshold?: number;
  /**
   * Also compare explanations and replacements of findings on the same lines (`explainsSameDefect`). Applies only
   * when both are graded `proven`: a draft nobody confirmed is never dropped for its wording. Default false.
   */
  compareText?: boolean;
}

/**
 * Shared words from which two findings on the same lines explain the same defect. Measured on 26 pairs of nearby
 * findings Prunae had posted: reworded repeats of one line scored 0.26 or more (one of those ten is arguable), unclear
 * pairs up to 0.20, clearly different defects 0.10 or less.
 */
const SAME_TEXT_THRESHOLD = 0.25;

const PROSE_STOPWORDS = new Set([
  ...STOPWORDS,
  "so", "as", "any", "only", "if", "then", "than", "but", "has", "have", "do", "does", "which", "while", "into",
  "after", "before", "still", "never", "always", "every",
]);

/** The significant words of a finding's title and explanation, code included (`saveUser` reads as "save", "user"). */
function textTokens(f: GroupableFinding): Set<string> {
  const words = `${f.title} ${withoutFix(f.body ?? "")}`.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/);
  return new Set(words.filter((w) => w.length > 2 && !PROSE_STOPWORDS.has(w)).map((w) => (w.length > 4 ? w.replace(/(?:ing|ed|es|s)$/, "") : w)));
}

/** Whether two confirmed findings of one file on the same lines propose the same replacement or explain the same failure. */
function explainsSameDefect(a: GroupableFinding, b: GroupableFinding): boolean {
  if (a.critiqueGrade !== "proven" || b.critiqueGrade !== "proven") return false;
  // Explicit root causes that differ (two leaked secrets of one line) stay apart, however alike their texts are.
  if (a.groupKey && b.groupKey && a.groupKey !== b.groupKey) return false;
  const [as, ae] = rangeOf(a);
  const [bs, be] = rangeOf(b);
  if (as > be || bs > ae) return false;
  const fix = a.suggestion?.trim();
  if (fix && as === bs && ae === be && fix === b.suggestion?.trim()) return true;
  if (!a.body || !b.body) return false;
  return jaccard(textTokens(a), textTokens(b)) >= SAME_TEXT_THRESHOLD;
}

/** Two leaked secrets: their titles are alike, but each one must be reported and rotated. */
function differentSecrets(a: GroupableFinding, b: GroupableFinding): boolean {
  return a.groupKey !== b.groupKey && [a, b].every((f) => f.groupKey?.startsWith("secret:"));
}

/** True when two findings describe the same defect at (nearly) the same place. */
export function isDuplicateFinding(a: GroupableFinding, b: GroupableFinding, options: DedupeOptions = {}): boolean {
  if (normalizeFindingPathKey(a.path) !== normalizeFindingPathKey(b.path)) return false;
  const gap = Math.max(0, options.lineGap ?? DEFAULT_DEDUPE_LINE_GAP);
  const [as, ae] = rangeOf(a);
  const [bs, be] = rangeOf(b);
  if (as > be + gap || bs > ae + gap) return false;
  if (a.groupKey !== undefined && a.groupKey !== "" && a.groupKey === b.groupKey) return true;
  const similarity = titleSimilarity(a.title, b.title);
  if (similarity >= (options.titleThreshold ?? 0.5)) return true;
  if (normalizeCategory(a.category) === normalizeCategory(b.category) && similarity >= (options.sameCategoryThreshold ?? 0.25)) return true;
  return options.compareText === true && explainsSameDefect(a, b);
}

export interface DuplicateLink {
  /** The finding that survives. */
  keptId: string;
  /** The finding folded into it. */
  droppedId: string;
}

export interface DedupeResult<T extends GroupableFinding> {
  /** Survivors, strongest first. */
  findings: T[];
  duplicates: DuplicateLink[];
}

/**
 * Collapses duplicates across stages. Findings are visited strongest first, so the survivor of every cluster is its
 * highest-severity, best-graded, most confident member. The findings are of one round, where different `secret:` keys are
 * different secrets (across rounds the key moves with its line, so `isDuplicateFinding` does not decide on it).
 */
export function dedupeFindings<T extends GroupableFinding>(findings: readonly T[], options: DedupeOptions = {}): DedupeResult<T> {
  const sorted = [...findings].sort(compareFindings);
  const kept: T[] = [];
  const duplicates: DuplicateLink[] = [];
  for (const finding of sorted) {
    const keeper = kept.find((k) => !differentSecrets(k, finding) && isDuplicateFinding(k, finding, options));
    if (keeper) duplicates.push({ keptId: keeper.id, droppedId: finding.id });
    else kept.push(finding);
  }
  return { findings: kept, duplicates };
}

/** The root-cause key of a finding: its explicit `groupKey`, else `category:normalized-title`. */
export function rootCauseKey(finding: Pick<GroupableFinding, "category" | "title" | "groupKey">): string {
  const explicit = finding.groupKey?.trim();
  if (explicit) return explicit;
  const title = normalizeTitle(finding.title).replace(/ /g, "-") || "untitled";
  return `${normalizeCategory(finding.category) || "general"}:${title}`.slice(0, 160);
}

export interface FindingGroup<T extends GroupableFinding> {
  key: string;
  /** The strongest member: the one posted. */
  primary: T;
  /** Other locations of the same root cause, strongest first. */
  others: T[];
}

export interface FindingLocation {
  path: string;
  line: number;
  endLine?: number;
}

/** Groups findings by root cause. Groups are ordered by their primary, strongest first. */
export function groupFindings<T extends GroupableFinding>(findings: readonly T[]): FindingGroup<T>[] {
  const byKey = new Map<string, T[]>();
  for (const finding of [...findings].sort(compareFindings)) {
    const key = rootCauseKey(finding);
    const members = byKey.get(key);
    if (members) members.push(finding);
    else byKey.set(key, [finding]);
  }
  const groups: FindingGroup<T>[] = [];
  for (const [key, members] of byKey) {
    const [primary, ...others] = members;
    if (primary) groups.push({ key, primary, others });
  }
  return groups.sort((a, b) => compareFindings(a.primary, b.primary));
}

/** Every finding of a group, primary first. */
export function groupMembers<T extends GroupableFinding>(group: FindingGroup<T>): T[] {
  return [group.primary, ...group.others];
}

/** The `Also at` locations of a group: its other members, without repeats or the primary's own location. */
export function alsoAtLocations<T extends GroupableFinding>(group: FindingGroup<T>): FindingLocation[] {
  const seen = new Set([`${normalizeFindingPathKey(group.primary.path)}:${group.primary.line}`]);
  const out: FindingLocation[] = [];
  for (const other of group.others) {
    const id = `${normalizeFindingPathKey(other.path)}:${other.line}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(other.endLine !== undefined && other.endLine > other.line ? { path: other.path, line: other.line, endLine: other.endLine } : { path: other.path, line: other.line });
  }
  return out;
}

export interface PartitionOptions<G> {
  /** Default 15. */
  maxInlineComments?: number;
  /** Whether a group can be posted as an inline comment (its location maps onto the diff). */
  isAnchored: (group: G) => boolean;
  /** Whether an anchored group may be inline at all (e.g. above the severity floor); others go to `overflow`. */
  inlineEligible?: (group: G) => boolean;
}

export interface PublicationPartition<G> {
  /** Posted as inline review comments (strongest first, at most `maxInlineComments`). */
  inline: G[];
  /** Anchored, but over the cap or not eligible inline: listed in the summary. */
  overflow: G[];
  /** Could not be anchored to the diff: listed in the summary. */
  unanchored: G[];
}

/** Splits ranked groups into inline comments and summary-only entries. Input order is preserved in every bucket. */
export function partitionForPublishing<G>(groups: readonly G[], options: PartitionOptions<G>): PublicationPartition<G> {
  const max = Math.max(0, Math.floor(options.maxInlineComments ?? DEFAULT_MAX_INLINE_COMMENTS));
  const out: PublicationPartition<G> = { inline: [], overflow: [], unanchored: [] };
  for (const group of groups) {
    if (!options.isAnchored(group)) out.unanchored.push(group);
    else if (out.inline.length < max && (options.inlineEligible?.(group) ?? true)) out.inline.push(group);
    else out.overflow.push(group);
  }
  return out;
}
