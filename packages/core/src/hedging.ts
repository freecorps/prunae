/**
 * Requests that are not defect claims: "verify that…", "consider…", "might…", questions, asks for tests, docs or
 * comments, naming and style preferences. A reviewer that posts these as findings makes the author do its homework.
 *
 * The phrase list is data ({@link HEDGING_PHRASES}, English and Portuguese). A finding is dropped only when it
 * contains a hedge AND no clause of it states a concrete failure ({@link CONCRETE_FAILURE_PATTERNS}) without a hedge.
 * "Ensure the transaction is rolled back: when `insert` throws, the lock is never released" keeps its finding; "Verify
 * that the lock is released" does not.
 *
 * Pure: no I/O.
 */

export type HedgeKind = "request" | "speculation" | "question" | "tests_docs" | "style";

export interface HedgePhrase {
  /** Stable id, recorded in the gate outcome. */
  id: string;
  kind: HedgeKind;
  lang: "en" | "pt";
  pattern: RegExp;
  /**
   * `clause`: matched against the title and each body clause on its own, so `^` anchors to a clause start. Imperatives
   * ("Verify that…") only hedge at the start of a clause; "sends no check that the member…" is a claim, not a request.
   */
  scope?: "clause";
}

/** Every phrase that marks a request or a speculation instead of a defect claim. */
export const HEDGING_PHRASES: readonly HedgePhrase[] = [
  // Requests to go and check something.
  { id: "verify", kind: "request", lang: "en", scope: "clause", pattern: /^(?:please\s+)?(?:verify|confirm|validate|check)\s+(?:that|whether|if|the|this|it|how)\b/i },
  { id: "double-check", kind: "request", lang: "en", pattern: /\b(?:double[- ]check|make sure|be sure to|ensure that|ensure\b)/i },
  { id: "consider", kind: "request", lang: "en", pattern: /\b(?:consider(?:ing)?|you (?:may|might) want to|it (?:may|might) be (?:worth|better|good|wise)|would be (?:better|nice|good|cleaner)|recommend(?:ed)?|suggest(?:ion)?)\b/i },
  { id: "investigate", kind: "request", lang: "en", pattern: /\b(?:investigate|look into|keep an eye on|be careful|be aware)\b/i },
  { id: "pt-verify", kind: "request", lang: "pt", scope: "clause", pattern: /^(?:por favor,?\s+)?(?:verifi(?:que|car)|confirm(?:e|ar)|cheque|checar|valide|garant(?:a|ir) que|certifique-se|assegure-se)\b/i },
  { id: "pt-consider", kind: "request", lang: "pt", pattern: /\b(?:consider(?:e|ar)|sugiro|sugest[aã]o|recomend(?:o|a-se|ado)|seria (?:bom|melhor|interessante)|vale a pena|talvez valha)\b/i },
  // Speculation without a claim.
  { id: "might", kind: "speculation", lang: "en", pattern: /\b(?:might|may|could)(?:\s+(?:potentially|possibly|eventually))?\s+(?:be|cause|lead|result|break|fail|introduce|not|have|need|throw|return|happen|affect)\b/i },
  { id: "potentially", kind: "speculation", lang: "en", pattern: /\b(?:potentially|possibly|perhaps|presumably|it seems|seems to|appears to|not sure|unclear whether|in some cases)\b/i },
  { id: "pt-might", kind: "speculation", lang: "pt", pattern: /\b(?:talvez|possivelmente|potencialmente|eventualmente|pode(?:ria)? (?:causar|gerar|quebrar|falhar|levar|ser|n[aã]o)|parece que|n[aã]o est[aá] claro)\b/i },
  // Questions to the author.
  { id: "question", kind: "question", lang: "en", scope: "clause", pattern: /^(?:is|are|was|were|should|shouldn't|could|can|do|does|did|why|what|how|would|will|has|have)\b[^.!]*\?\s*$/i },
  { id: "pt-question", kind: "question", lang: "pt", scope: "clause", pattern: /^(?:[eé]|isso|est[aá]|deveria|por que|porque|o que|como|ser[aá])\b[^.!]*\?\s*$/i },
  // Asks for tests, documentation or comments.
  { id: "tests-docs", kind: "tests_docs", lang: "en", pattern: /\b(?:add(?:ing)?|write|missing|lacks?|no)\s+(?:(?:a|an|some|more|unit|integration|e2e|regression)\s+)*(?:tests?|test coverage|coverage|docs?|documentation|docstrings?|jsdoc|comments?|changelog(?: entry)?)\b/i },
  { id: "pt-tests-docs", kind: "tests_docs", lang: "pt", pattern: /\b(?:adicion(?:e|ar)|escrev(?:a|er)|falta(?:m)?|sem)\s+(?:(?:um|uns|mais|alguns)\s+)?(?:testes?|cobertura|documenta[cç][aã]o|coment[aá]rios?|docstrings?)\b/i },
  // Naming and style preferences.
  { id: "style", kind: "style", lang: "en", pattern: /\b(?:rename|more descriptive|naming (?:convention|is|could|should)|inconsistent naming|readability|readable|code style|stylistic|for clarity|cleaner|nit(?:pick)?|formatting|inconsistent (?:naming|style|formatting)|magic number)\b/i },
  { id: "pt-style", kind: "style", lang: "pt", pattern: /\b(?:renome(?:ie|ar)|nome mais descritivo|legibilidade|estilo de c[oó]digo|mais leg[ií]vel|n[uú]mero m[aá]gico|formata[cç][aã]o)\b/i },
];

/**
 * A clause that states an observable failure: what breaks and how. Only counts when the same clause carries no hedge
 * ("may throw" is speculation; "throws when `id` is empty" is a claim).
 */
export const CONCRETE_FAILURE_PATTERNS: readonly RegExp[] = [
  /\b(?:throws?|raises?|crash(?:es)?|panics?|aborts?|hangs?|deadlocks?|overflows?|underflows?|leaks?|corrupts?|overwrites?|truncates?|double[- ](?:counts?|charges?|frees?|sends?)|\w+(?:ed|s)? twice|is (?:lost|dropped|skipped|ignored|swallowed|never \w+)|are (?:lost|dropped|skipped|ignored|never \w+)|never \w+|returns? (?:null|nil|none|undefined|nan|early|an? (?:empty|wrong|stale|negative)|the wrong|stale|wrong|before)|fails? (?:to|when|for|on|with|if)|silently|bypass(?:es|ed)?|exposes?|leaks? (?:the|a|an)?|allows? (?:any|an?|the|unauthenticated|users?|attackers?)|off[- ]by[- ]one|infinite loop|unbounded|race(?: condition)?|toctou|use[- ]after[- ]free|null (?:pointer|dereference)|typeerror|referenceerror|nullpointerexception|unhandled (?:rejection|exception|error)|out of bounds|index out of range|sql injection|command injection|injection|xss|ssrf|path traversal|open redirect|data loss|wrong (?:result|value|order|total|amount|type)|incorrect (?:result|value|total|amount)|duplicates?|is undefined when|is null when|evaluates to|does nothing|has no effect|no longer|sees? no|(?:is|are) never|anyway|rather than (?:by )?the|without (?:the|a|an|any) [\w-]+ (?:guard|check|lock|validation|auth(?:orization|entication)?))\b/i,
  /\b(?:will|would) (?:throw|crash|fail|panic|hang|leak|overflow|deadlock|corrupt|return|lose|drop|skip|double|never)\b/i,
  /\b(?:lan[cç]a|quebra|falha (?:ao|quando|se|com)|trava|vaza|corrompe|sobrescreve|duplica|perde|[eé] perdid[oa]|[eé] ignorad[oa]|nunca [eé]|retorna (?:null|undefined|vazio|errado|antes|cedo|o valor errado)|estoura|entra em loop|permite que|exp[oõ]e|injeção|condi[cç][aã]o de corrida|valor errado|resultado errado)\b/i,
];

/** A modal or request inside a clause disqualifies its failure statement. */
const CLAUSE_HEDGE =
  /\b(?:might|may|could|possibl[ey]|potential(?:ly)?|perhaps|probably|presumably|verify|confirm|ensure|consider|make sure|double[- ]check|talvez|pode(?:ria)?|poss[ií]ve(?:l|lmente)|potencia(?:l|lmente)|eventualmente|verifi(?:que|car)|confirm(?:e|ar)|garant(?:a|ir)|consider(?:e|ar))\b/i;

export interface HedgingVerdict {
  /** The finding asks or speculates and never states a concrete failure: drop it. */
  hedged: boolean;
  /** Ids of the phrases found (title first). */
  phrases: string[];
  /** The first unhedged clause stating a concrete failure, when there is one. */
  concrete?: string;
}

/** Splits prose into clauses; code spans count as plain words. */
function clauses(text: string): string[] {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .split(/(?<=[.!?])\s+|\n+|[;:]\s+|,\s+(?:and|but|so|then|which|e|mas|ent[aã]o)\s+|\s+(?:—|–|-)\s+/i)
    .map((c) => c.trim())
    .filter((c) => c !== "");
}

/** Removes the `**Suggested fix** …` tail Prunae appends: a fix is advice by nature. */
function withoutFix(body: string): string {
  const at = body.search(/\*\*\s*suggested\s+fix\s*\*\*/i);
  return at === -1 ? body : body.slice(0, at);
}

/** Whether a finding's title and body are a request or speculation rather than a defect claim. */
export function classifyHedging(title: string, body: string): HedgingVerdict {
  const prose = withoutFix(body);
  const phrases: string[] = [];
  const titleText = title.trim();
  const bodyClauses = clauses(prose);
  for (const phrase of HEDGING_PHRASES) {
    // Clause-scoped phrases (questions, imperatives) are anchored to the title or one clause of the body.
    const hit = phrase.scope === "clause"
      ? [titleText, ...bodyClauses].some((t) => phrase.pattern.test(t))
      : phrase.pattern.test(titleText) || phrase.pattern.test(prose);
    if (hit) phrases.push(phrase.id);
  }
  if (phrases.length === 0) return { hedged: false, phrases };
  for (const clause of [...clauses(titleText), ...bodyClauses]) {
    if (CLAUSE_HEDGE.test(clause)) continue;
    if (CONCRETE_FAILURE_PATTERNS.some((p) => p.test(clause))) return { hedged: false, phrases, concrete: clause.slice(0, 200) };
  }
  return { hedged: true, phrases };
}
