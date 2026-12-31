/**
 * Relevance ranking of learned rules for one review part's Context Pack (freecorps/prunae#21).
 *
 * Pure: the same inputs always give the same ranking. Vector similarities, when the caller has them
 * (`semanticRules.ts`), are one of those inputs, and every rule still ranks without them:
 *
 * - **Scope** (hard filter): the rule must be active, belong to the repository (or be org-wide), and a `pathGlob`, when
 *   set, must match at least one of the part's paths.
 * - **Path score**: a glob that matches scores by how much of the part it covers and how specific it is; a repo-wide
 *   rule gets a neutral prior.
 * - **Text score**: Okapi BM25 of the part's identifiers and words (paths + diff) against each rule's text, rationale
 *   and glob, computed over the candidate rules as the corpus and normalized to `[0, 1]`. Identifiers are split on
 *   camelCase / snake_case so `parseInvoiceTotal` matches a rule about "invoice totals".
 * - **Semantic score**: the rule's cosine similarity to the part, relative to the best candidate's. It takes 60% of
 *   the text score of the rules the vector index returned; a rule it does not have yet keeps its BM25 score.
 * - **Track record**: the Laplace-smoothed keep rate `(hits + 1) / (hits + dismissals + 2)`.
 *
 * `score = 0.4 · path + 0.45 · text + 0.15 · keepRate`, ties broken by hit count, then rule text and id.
 */
import { matchGlob } from "@freecorps/prunae-core";
import type { LearnedRuleInput } from "./instructions.ts";

export interface RetrievableRule extends LearnedRuleInput {
  dismissCount?: number;
}

export interface RuleQuery {
  /** Files of the review part. */
  paths: readonly string[];
  /** Diff (or any text) of the part: its identifiers and words drive the text score. */
  text?: string;
  /** Only rules without a repository or of this repository apply. */
  repoId?: string;
  /** Cosine similarity of the part to each rule id, from the vector index. Absent = lexical ranking only. */
  semantic?: ReadonlyMap<string, number>;
  /** How many rules to keep. Default 8. */
  topK?: number;
}

export interface ScoredRule<R extends RetrievableRule = RetrievableRule> {
  rule: R;
  score: number;
  pathScore: number;
  /** BM25, blended with `semanticScore` when the rule has one. */
  textScore: number;
  semanticScore?: number;
  keepRate: number;
}

export const RULE_SCORE_WEIGHTS = { path: 0.4, text: 0.45, keepRate: 0.15 } as const;
/**
 * Share of the text score that similarity takes when the vector index knows the rule. Above half, because the best BM25
 * match always scores 1, however incidental its shared words: when the two disagree completely, meaning wins.
 */
const SEMANTIC_SHARE = 0.6;
/**
 * Cosine distance from the best candidate at which similarity counts for nothing. Embeddings of code against prose sit
 * in a narrow band whose level varies per diff, so only the gap to the best is meaningful, not the value itself.
 */
const SEMANTIC_WINDOW = 0.2;
const REPO_WIDE_PATH_PRIOR = 0.35;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

const STOPWORDS = new Set(
  "a an and are as at be but by do does for from has have if in into is it its never not of on or so such that the their then there these this to use used uses using was when where which while with without should must always only any all can may will would you your we our than via per".split(
    " ",
  ),
);

/**
 * Lowercase terms of a text: words and identifier parts (camelCase, snake_case, kebab-case, paths), stop words out.
 * Letters of any script count, without their accents (`sessão` and `sessao` meet).
 */
export function tokenizeForRetrieval(text: string): string[] {
  const out: string[] = [];
  const plain = text.normalize("NFKD").replace(/\p{M}+/gu, "");
  for (const raw of plain.match(/\p{L}[\p{L}\p{N}]*/gu) ?? []) {
    const parts = raw
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
      .split(" ");
    const pieces = parts.length > 1 ? [raw, ...parts] : parts;
    for (const piece of pieces) {
      const word = piece.toLowerCase();
      const term = stem(word);
      if (term.length < 2 || STOPWORDS.has(word) || STOPWORDS.has(term)) continue;
      out.push(term);
    }
  }
  return out;
}

/** A tiny suffix stripper so `totals` / `total`, `retries` / `retry`, `parsing` / `parsed` / `parses` / `parse` meet. */
function stem(term: string): string {
  if (term.length > 4 && term.endsWith("ies")) return `${term.slice(0, -3)}y`;
  let base = term.length > 3 && term.endsWith("s") && !term.endsWith("ss") ? term.slice(0, -1) : term;
  if (base.length > 5 && base.endsWith("ing")) base = base.slice(0, -3);
  else if (base.length > 4 && base.endsWith("ed")) base = base.slice(0, -2);
  return base.length > 3 && base.endsWith("e") ? base.slice(0, -1) : base;
}

function inScope(rule: RetrievableRule, repoId: string | undefined): boolean {
  if (!rule.active || rule.rule.trim() === "") return false;
  if (rule.repoId !== undefined && rule.repoId !== repoId) return false;
  return true;
}

/** Whether a rule applies to `path` in `repoId` (scope only: active, repository, glob). */
export function ruleCoversPath(rule: RetrievableRule, repoId: string | undefined, path: string): boolean {
  if (!inScope(rule, repoId)) return false;
  const glob = rule.pathGlob?.trim();
  return !glob || matchGlob(glob, path);
}

/** Literal characters of a glob: `src/billing/**` is more specific than `**\/*.ts`. */
function globSpecificity(glob: string): number {
  const literal = glob.replace(/\*\*|\*|\?|\[[^\]]*\]|\{[^}]*\}/g, "").replace(/\/+/g, "/").length;
  return Math.min(1, literal / 24);
}

function pathScore(rule: RetrievableRule, paths: readonly string[]): number | null {
  const glob = rule.pathGlob?.trim();
  if (!glob) return REPO_WIDE_PATH_PRIOR;
  const matched = paths.filter((p) => matchGlob(glob, p)).length;
  if (matched === 0) return null;
  const coverage = paths.length > 0 ? matched / paths.length : 0;
  return 0.5 + 0.25 * coverage + 0.25 * globSpecificity(glob);
}

function keepRate(rule: RetrievableRule): number {
  const hits = Math.max(0, rule.hitCount ?? 0);
  const dismissals = Math.max(0, rule.dismissCount ?? 0);
  return (hits + 1) / (hits + dismissals + 2);
}

function ruleDocument(rule: RetrievableRule): string[] {
  return tokenizeForRetrieval([rule.rule, rule.rationale ?? "", rule.pathGlob ?? ""].join(" "));
}

/**
 * Ranks the in-scope rules for a review part and returns the top `topK` (most relevant first). Every rule returned
 * applies to the part (scope is a filter, not a score).
 */
export function scoreRules<R extends RetrievableRule>(rules: readonly R[], query: RuleQuery): ScoredRule<R>[] {
  const candidates: { rule: R; pathScore: number; terms: string[] }[] = [];
  for (const rule of rules) {
    if (!inScope(rule, query.repoId)) continue;
    const ps = pathScore(rule, query.paths);
    if (ps === null) continue;
    candidates.push({ rule, pathScore: ps, terms: ruleDocument(rule) });
  }
  if (candidates.length === 0) return [];

  // Query terms: every distinct term of the paths and the part's text.
  const queryTerms = new Set(tokenizeForRetrieval(`${query.paths.join(" ")} ${query.text ?? ""}`));
  const docFreq = new Map<string, number>();
  for (const c of candidates) for (const term of new Set(c.terms)) docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
  const avgLength = candidates.reduce((n, c) => n + c.terms.length, 0) / candidates.length || 1;
  const n = candidates.length;

  const raw = candidates.map((c) => {
    const tf = new Map<string, number>();
    for (const term of c.terms) tf.set(term, (tf.get(term) ?? 0) + 1);
    let score = 0;
    for (const [term, f] of tf) {
      if (!queryTerms.has(term)) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += (idf * f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * c.terms.length) / avgLength));
    }
    return score;
  });
  const maxRaw = Math.max(0, ...raw);

  // Relative to the best rule that applies here: the index also returns rules of other repositories and paths.
  const similarity = (rule: R): number | undefined => (rule.id !== undefined ? query.semantic?.get(rule.id) : undefined);
  const closest = Math.max(...candidates.map((c) => similarity(c.rule) ?? -Infinity));

  const scored = candidates.map((c, i) => {
    const lexical = maxRaw > 0 ? (raw[i] ?? 0) / maxRaw : 0;
    const cosine = similarity(c.rule);
    const semanticScore = cosine !== undefined ? Math.max(0, 1 - (closest - cosine) / SEMANTIC_WINDOW) : undefined;
    const textScore = semanticScore !== undefined ? (1 - SEMANTIC_SHARE) * lexical + SEMANTIC_SHARE * semanticScore : lexical;
    const kr = keepRate(c.rule);
    const score = RULE_SCORE_WEIGHTS.path * c.pathScore + RULE_SCORE_WEIGHTS.text * textScore + RULE_SCORE_WEIGHTS.keepRate * kr;
    return { rule: c.rule, score: Math.round(score * 1e6) / 1e6, pathScore: c.pathScore, textScore, ...(semanticScore !== undefined ? { semanticScore } : {}), keepRate: kr };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (b.rule.hitCount ?? 0) - (a.rule.hitCount ?? 0) ||
      (a.rule.rule < b.rule.rule ? -1 : a.rule.rule > b.rule.rule ? 1 : 0) ||
      ((a.rule.id ?? "") < (b.rule.id ?? "") ? -1 : (a.rule.id ?? "") > (b.rule.id ?? "") ? 1 : 0),
  );
  return scored.slice(0, Math.max(1, query.topK ?? 8));
}

/** The top-K relevant active rules for a review part, most relevant first. */
export function selectRelevantRules<R extends RetrievableRule>(rules: readonly R[], query: RuleQuery): R[] {
  return scoreRules(rules, query).map((s) => s.rule);
}
