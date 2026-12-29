/**
 * Semantic side of learned-rule retrieval (Epic 5): asks the `learnedRules.semantic` vector index which rules are close
 * in meaning to a review part. `scoreRules` blends the answer with BM25, so a rule about "money rounding" is found for
 * a diff that only says `toFixed(2)`.
 *
 * The index is a hint, never a dependency: it is eventually consistent and may be missing or slow, so callers match
 * its ids against the rules they read from the database, and a failed search leaves the lexical ranking as it was.
 */
import type { ReviewPart } from "@freecorps/prunae-core";
import { ruleCoversPath, type RetrievableRule } from "./rulesRetrieval.ts";

/** Best matches of the vector index for a text, among the active rules of the organization. */
export type RuleSearch = (query: { text: string; limit: number }) => Promise<readonly { _id: string; _score: number }[]>;

export interface SemanticRules {
  /** Cosine similarity by rule id. Absent when there was nothing to choose or the search failed. */
  scores?: ReadonlyMap<string, number>;
  error?: string;
}

/** Vectorize's ceiling without metadata. */
const SEARCH_LIMIT = 100;
/** Keeps the query within the embedding model's 8,192 tokens, even for dense code. */
const MAX_QUERY_CHARS = 8_000;
const MAX_PATH_CHARS = 1_000;
export const RULE_SEARCH_TIMEOUT_MS = 4_000;

/**
 * What a part is about, for the embedding: its paths, then its changed lines without diff syntax. Every file gets an
 * equal share, so one large file does not hide the others.
 */
export function semanticRuleQuery(part: Pick<ReviewPart, "files">): string {
  const paths = [...new Set(part.files.map((f) => f.path))].join("\n").slice(0, MAX_PATH_CHARS);
  const share = Math.floor((MAX_QUERY_CHARS - MAX_PATH_CHARS) / Math.max(1, part.files.length));
  const changes = part.files.map((file) => {
    const lines: string[] = [];
    let left = share;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        const text = line.content.trim();
        if (line.kind === "context" || text === "") continue;
        if (left <= 0) return lines.join("\n");
        lines.push(text.slice(0, left));
        left -= text.length + 1;
      }
    }
    return lines.join("\n");
  });
  return [paths, ...changes].filter((s) => s !== "").join("\n").slice(0, MAX_QUERY_CHARS);
}

/**
 * Similarity of the rules to one part. Never throws. Ranking only chooses which rules make the cut (the Context Pack has
 * its own order), so nothing is searched while every rule that applies fits in `topK`.
 */
export async function searchSemanticRules(
  search: RuleSearch,
  input: { rules: readonly RetrievableRule[]; part: Pick<ReviewPart, "files">; repoId: string; topK: number; timeoutMs?: number },
): Promise<SemanticRules> {
  const paths = [...new Set(input.part.files.map((f) => f.path))];
  const candidates = input.rules.filter((rule) => paths.some((path) => ruleCoversPath(rule, input.repoId, path)));
  if (candidates.length <= input.topK) return {};
  const timeoutMs = input.timeoutMs ?? RULE_SEARCH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const hits = await Promise.race([
      search({ text: semanticRuleQuery(input.part), limit: SEARCH_LIMIT }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    const scores = new Map(hits.map((hit) => [hit._id, hit._score]));
    // A full answer was cut: a rule missing from it is at most as close as its last hit. Without a score it would keep
    // its whole text score and rank above closer rules.
    if (hits.length >= SEARCH_LIMIT) {
      const furthest = Math.min(...scores.values());
      for (const { id } of candidates) if (id !== undefined && !scores.has(id)) scores.set(id, furthest);
    }
    return { scores };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
