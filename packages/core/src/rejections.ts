/**
 * Memory of rejected findings: a maintainer who dismissed a finding (a `-1` reaction, `@prunae ignore`, a disputing
 * reply, the dashboard) should not see it again in the next round, nor, when it is clearly the same claim, in the
 * next pull request.
 *
 * A fingerprint is the finding's normalized path, the declaration enclosing it (from the symbol extractor), its
 * category and the significant tokens of its title. Matching:
 *
 * - same PR: same path, same category, the same enclosing symbol (or one side unknown), and title tokens at least
 *   {@link SAME_PR_SIMILARITY} similar (Jaccard);
 * - other PRs of the repository: same path, same category, the same enclosing symbol (both known, or both at file
 *   level), and titles at least {@link CROSS_PR_SIMILARITY} similar. Security and data-loss findings are never
 *   suppressed across PRs: the code may have regressed.
 *
 * Pure: no I/O.
 */
import { detectLanguage, extractSymbols, type SourceSymbol } from "./symbols.ts";

/** Title-token Jaccard needed to match a rejection in the same pull request. */
export const SAME_PR_SIMILARITY = 0.5;
/** Title-token Jaccard needed to match a rejection from another pull request of the repository. */
export const CROSS_PR_SIMILARITY = 0.8;
/** Categories a rejection in another PR never suppresses (security and data loss, under any of their names). */
export const NEVER_SUPPRESSED_ACROSS_PRS = /secur|vulnerab|auth|inject|xss|ssrf|csrf|secret|credential|privacy|data-?loss|corrupt|integrity/i;

export interface FindingFingerprint {
  path: string;
  /** Enclosing declaration (`Class.method`, `function`), `""` at file level or when unknown. */
  symbol: string;
  category: string;
  /** Sorted, deduplicated significant title tokens. */
  tokens: string[];
}

export type RejectedMemoryMode = "same_pr" | "repo" | "off";

export interface RejectedFingerprint extends FindingFingerprint {
  prNumber: number;
  /** The rejected finding, for the trace. */
  findingId?: string;
  title?: string;
}

export interface RejectionMatch {
  rejected: RejectedFingerprint;
  similarity: number;
  scope: "same_pr" | "repo";
}

const STOPWORDS = new Set(
  (
    "a an the of on in at to for is are be been being and or not no with by from when this that it its can may " +
    "line lines here there should would could will into onto than then so as if but also only just via per after without " +
    "o os um uma de do da dos das em no na nos nas para por com sem ou que se ser esta nao"
  ).split(" "),
);

const CATEGORY_ALIASES: Readonly<Record<string, string>> = {
  bug: "correctness",
  logic: "correctness",
  "logic-error": "correctness",
  error: "correctness",
  "error-handling": "reliability",
  robustness: "reliability",
  resilience: "reliability",
  race: "concurrency",
  "race-condition": "concurrency",
  perf: "performance",
  api: "api-contract",
  contract: "api-contract",
  compatibility: "api-contract",
  "breaking-change": "api-contract",
  vulnerability: "security",
  auth: "security",
  "data-integrity": "data-loss",
  style: "maintainability",
  readability: "maintainability",
};

export function normalizeFingerprintPath(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/^[ab]\//, "").toLowerCase();
}

export function normalizeFingerprintCategory(category: string): string {
  const key = category.trim().toLowerCase().replace(/[\s_]+/g, "-");
  return CATEGORY_ALIASES[key] ?? key;
}

/** Light stemming so "missing" / "misses" / "missed" and "checks" / "check" meet. */
function stem(word: string): string {
  if (word.length <= 4) return word;
  for (const suffix of ["ing", "ed", "s"]) {
    // Only plural-looking `s`: status, class, analysis and focus keep theirs.
    if (suffix === "s" && /(?:ss|us|is)$/.test(word)) continue;
    if (word.endsWith(suffix) && word.length - suffix.length >= 3) return word.slice(0, -suffix.length);
  }
  return word;
}

/** Significant title tokens: words and identifiers (camelCase split), lowercased, stemmed, without numbers. */
export function fingerprintTokens(title: string): string[] {
  const words = title
    .replace(/\b(?:at |on |in )?lines? \d+(?:\s*[-–]\s*\d+)?/gi, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !/^\d+$/.test(w) && !STOPWORDS.has(w))
    .map(stem);
  return [...new Set(words)].sort();
}

/** Jaccard similarity of two token sets (0..1). */
export function tokenJaccard(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  const set = new Set(a);
  let shared = 0;
  for (const t of new Set(b)) if (set.has(t)) shared += 1;
  const union = set.size + new Set(b).size - shared;
  return union === 0 ? 0 : shared / union;
}

/**
 * The innermost declaration around `line..endLine` in a head file, as `Parent.name` (`""` when the range is at file
 * level or the language is unsupported).
 */
export function enclosingSymbolName(source: string, path: string, line: number, endLine: number = line, symbols?: readonly SourceSymbol[]): string {
  const list = symbols ?? extractSymbols(source, path, detectLanguage(path));
  let best: SourceSymbol | undefined;
  for (const s of list) {
    if (s.startLine <= line && endLine <= s.endLine && (!best || s.endLine - s.startLine <= best.endLine - best.startLine)) best = s;
  }
  if (!best) return "";
  return best.parent ? `${best.parent}.${best.name}` : best.name;
}

export function findingFingerprint(input: { path: string; symbol?: string; category: string; title: string }): FindingFingerprint {
  return {
    path: normalizeFingerprintPath(input.path),
    symbol: (input.symbol ?? "").trim(),
    category: normalizeFingerprintCategory(input.category),
    tokens: fingerprintTokens(input.title),
  };
}

/**
 * The rejection a draft repeats, if any (the most similar one; same-PR matches win ties). `mode` limits the memory:
 * `same_pr` only looks at rejections in this pull request, `off` never matches.
 */
export function matchRejected(
  draft: FindingFingerprint,
  rejected: readonly RejectedFingerprint[],
  prNumber: number,
  mode: RejectedMemoryMode = "repo",
): RejectionMatch | null {
  if (mode === "off") return null;
  let best: RejectionMatch | null = null;
  for (const r of rejected) {
    if (r.path !== draft.path || r.category !== draft.category) continue;
    const samePr = r.prNumber === prNumber;
    if (!samePr && (mode !== "repo" || NEVER_SUPPRESSED_ACROSS_PRS.test(draft.category))) continue;
    const symbolsAgree = samePr ? r.symbol === "" || draft.symbol === "" || r.symbol === draft.symbol : r.symbol === draft.symbol;
    if (!symbolsAgree) continue;
    const similarity = tokenJaccard(draft.tokens, r.tokens);
    if (similarity < (samePr ? SAME_PR_SIMILARITY : CROSS_PR_SIMILARITY)) continue;
    const candidate: RejectionMatch = { rejected: r, similarity, scope: samePr ? "same_pr" : "repo" };
    if (!best || similarity > best.similarity || (similarity === best.similarity && samePr && best.scope !== "same_pr")) best = candidate;
  }
  return best;
}
