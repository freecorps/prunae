import { CONCERN_PASSES, type ConcernPass, type ProfileValues, type ReviewLevel } from "@freecorps/prunae-core";
import { isScannable } from "./lookups.ts";

// ---------------------------------------------------------------------------------------------------------------
// Generation passes (docs/ARCHITECTURE.md, "Generation passes")
// ---------------------------------------------------------------------------------------------------------------

/**
 * One generation call plan of a part: a concern pass (one checklist), the intent pass (the only pass that sees the
 * PR description) or the fix-regression pass (incremental rounds with earlier findings).
 */
export type GenerationPassKind = ConcernPass | "intent" | "fix_regression";

export interface PartPassPlan {
  kind: GenerationPassKind;
  /** 0 for the diff as chunked; 1+ for a re-run with files and hunks in a different order. */
  sample: number;
}

/** How a part generates drafts, resolved from the review profile (plus test / eval overrides). */
export interface GenerationSettings {
  /** `auto`: chosen per part from file types and changed lines, at most `maxAutoPasses`. */
  concernPasses: "auto" | readonly ConcernPass[];
  maxAutoPasses: number;
  /**
   * `auto` concern passes for the whole pull request: a part runs `passBudget / parts` of them (at least one, at most
   * `maxAutoPasses`), so a large pull request costs a bounded number of calls instead of parts × passes.
   */
  passBudget: number;
  /** Lookup rounds a pass may use before it must report (≥ 1). */
  lookupRounds: number;
  /** Runs of each concern pass; extra runs see a reordered diff. */
  samples: number;
  intentPass: boolean;
  fixRegressionPass: boolean;
}

/** `auto` runs at most this many concern passes per part, by level. */
export const AUTO_PASS_LIMIT: Readonly<Record<ReviewLevel, number>> = { quiet: 1, balanced: 2, thorough: 4 };

/** `auto` concern passes for a whole pull request, by level (see `GenerationSettings.passBudget`). */
export const AUTO_PASS_BUDGET: Readonly<Record<ReviewLevel, number>> = { quiet: 3, balanced: 6, thorough: 12 };

export const DEFAULT_GENERATION_SETTINGS: Readonly<GenerationSettings> = {
  concernPasses: "auto",
  maxAutoPasses: AUTO_PASS_LIMIT.balanced,
  passBudget: AUTO_PASS_BUDGET.balanced,
  lookupRounds: 1,
  samples: 1,
  intentPass: true,
  fixRegressionPass: true,
};

type GenerationValues = Pick<
  ProfileValues,
  "level" | "generation.concern_passes" | "generation.lookup_rounds" | "generation.samples" | "generation.intent_pass" | "generation.fix_regression_pass"
>;

/** The profile's generation knobs, then `override` (tests and the offline eval) on top. */
export function resolveGenerationSettings(values: GenerationValues, override?: Partial<GenerationSettings>): GenerationSettings {
  const passes = values["generation.concern_passes"];
  const settings: GenerationSettings = {
    concernPasses: passes === "auto" ? "auto" : passes.filter((p): p is ConcernPass => (CONCERN_PASSES as readonly string[]).includes(p)),
    maxAutoPasses: AUTO_PASS_LIMIT[values.level],
    passBudget: AUTO_PASS_BUDGET[values.level],
    lookupRounds: values["generation.lookup_rounds"],
    samples: values["generation.samples"],
    intentPass: values["generation.intent_pass"],
    fixRegressionPass: values["generation.fix_regression_pass"],
    ...override,
  };
  if (settings.concernPasses !== "auto" && settings.concernPasses.length === 0) settings.concernPasses = ["logic"];
  settings.lookupRounds = Math.max(1, Math.min(4, Math.floor(settings.lookupRounds)));
  settings.samples = Math.max(1, Math.min(3, Math.floor(settings.samples)));
  settings.maxAutoPasses = Math.max(1, Math.min(CONCERN_PASSES.length, Math.floor(settings.maxAutoPasses)));
  settings.passBudget = Math.max(1, Math.floor(settings.passBudget));
  return settings;
}

/** How many `auto` concern passes one part of a `totalParts`-part review runs. */
export function autoPassesPerPart(settings: Pick<GenerationSettings, "maxAutoPasses" | "passBudget">, totalParts: number): number {
  return Math.max(1, Math.min(settings.maxAutoPasses, Math.floor(settings.passBudget / Math.max(1, totalParts))));
}

/** Changed (added or removed) diff lines of a rendered part, markers stripped. */
function changedLines(diff: string): string[] {
  const out: string[] = [];
  for (const line of diff.split("\n")) {
    const m = /^ *\d* +\d* ([+-])(.*)$/.exec(line);
    if (m?.[2] !== undefined) out.push(m[2]);
  }
  return out;
}

const UI_PATH = /\.(?:tsx|jsx|vue|svelte|astro|css|scss|sass|less|html)$/i;
const DOC_PATH = /\.(?:md|mdx|markdown|rst|txt|adoc)$/i;
const TEST_PATH = /(?:^|\/)(?:__tests__|tests?|spec|e2e)\/|\.(?:test|spec|e2e)\.[a-z0-9]+$|_test\.(?:go|py)$/i;
const COMMENT = /^\s*(?:\/\/|\/?\*|#(?!include|define|!)|<!--|--)/;

const SIGNALS: Readonly<Record<Exclude<ConcernPass, "logic">, RegExp>> = {
  state:
    /\b(?:await|async|Promise|then|retry|retries|attempt|lock|mutex|semaphore|transaction|commit|rollback|queue|status|state|pending|inflight|setTimeout|setInterval|debounce|throttle|cache|finally|abort|cancel|dispose|cleanup|close|release|subscribe|unsubscribe|listener|emit|step|workflow|idempot\w*|dedupe?|lease|ttl|expire\w*)\b/i,
  // Declarations and error paths only: ordinary code mentions requests, options or returns on almost every line.
  contracts:
    /\b(?:export|interface|type\s+\w+\s*=|class\s+\w+|function\s+\w+|def\s+\w+|func\s+\w+|fn\s+\w+|throws?|catch|reject|schema|route|endpoint)\b|^\s*(?:public|private|protected)\s/i,
  edges:
    /\b(?:parse\w*|JSON|Number|parseInt|parseFloat|split|slice|substring|substr|length|size|index\w*|limit|max|min|Math|Date|time\w*|toFixed|round|floor|ceil|encode\w*|decode\w*|trim|regex|RegExp|match|replace|offset|range|count|empty|null|undefined|NaN|Infinity)\b|\?\?|\[\s*-?\d+\s*\]|[<>]=?\s*\d/i,
  ui: /\b(?:use[A-Z]\w*|useEffect|useState|useMemo|useCallback|useRef|onClick|onChange|onSubmit|className|props|render|component|setState|aria-\w+|focus|scroll|keydown|navigate)\b/,
  claims: /\d|\b(?:always|never|only|must|guarantee\w*|returns?|ensures?|default\w*|at most|at least|TODO|FIXME)\b/i,
};

/**
 * Concern passes for one part, most relevant first. `logic` always runs; the others are ranked by deterministic
 * signals in the part's paths and changed lines (UI files for `ui`, docs / tests / changed comments for `claims`,
 * keyword hits for `state`, `contracts` and `edges`) and the top `limit` run. An explicit list runs as given.
 */
export function selectConcernPasses(files: readonly string[], diff: string, concernPasses: GenerationSettings["concernPasses"], limit: number): ConcernPass[] {
  if (concernPasses !== "auto") return [...new Set(concernPasses)];
  const lines = changedLines(diff);
  const code = lines.filter((l) => !COMMENT.test(l));
  const comments = lines.length - code.length;
  const hits = (re: RegExp, from: readonly string[]) => from.reduce((n, l) => n + (re.test(l) ? 1 : 0), 0);
  const uiFiles = files.filter((f) => UI_PATH.test(f)).length;
  const docFiles = files.filter((f) => DOC_PATH.test(f)).length;
  const testFiles = files.filter((f) => TEST_PATH.test(f)).length;
  const sourceFiles = files.length - docFiles;
  const score: Record<Exclude<ConcernPass, "logic">, number> = {
    // Lines are capped so one huge part never outranks the file-type signals of a small one.
    state: Math.min(40, hits(SIGNALS.state, code)),
    contracts: Math.min(40, hits(SIGNALS.contracts, code)) + (sourceFiles > 1 ? 5 : 0),
    edges: Math.min(40, hits(SIGNALS.edges, code)),
    ui: uiFiles > 0 ? 100 + hits(SIGNALS.ui, code) : 0,
    claims: (docFiles + testFiles > 0 ? 60 + 5 * (docFiles + testFiles) : 0) + Math.min(20, hits(SIGNALS.claims, lines.filter((l) => COMMENT.test(l)))) + (comments > 0 ? 1 : 0),
  };
  const ranked = (Object.keys(score) as Exclude<ConcernPass, "logic">[])
    .filter((p) => score[p] > 0)
    .sort((a, b) => score[b] - score[a] || CONCERN_PASSES.indexOf(a) - CONCERN_PASSES.indexOf(b));
  // A pure docs part has no code for `logic` to read: its claims pass goes first.
  const base: ConcernPass[] = sourceFiles === 0 && docFiles > 0 ? ["claims", "logic"] : ["logic"];
  const out = [...base, ...ranked.filter((p) => !base.includes(p))];
  return out.slice(0, Math.max(1, limit));
}

/**
 * Every generation call of a part: concern passes (× samples), then the intent and fix-regression passes. Under `auto`
 * the concern calls of all parts stay within `passBudget` (but every part runs at least `logic` once), and the extra
 * `intent` / `fix_regression` passes only run while the pull request fits within half the pass budget (`<= ceil(passBudget / 2)`
 * parts, i.e. ≤ 3 parts at `balanced`), so large multi-part PRs do not multiply them across every slice.
 */
export function planPartPasses(
  input: { files: readonly string[]; diff: string; description: string; hasPriorFindings: boolean; totalParts: number },
  settings: GenerationSettings,
): PartPassPlan[] {
  const plan: PartPassPlan[] = [];
  const concerns = selectConcernPasses(input.files, input.diff, settings.concernPasses, autoPassesPerPart(settings, input.totalParts));
  // Under `auto`, reordered samples spend the same pull-request budget as the passes they repeat: a part runs at most
  // `budget / parts` concern calls in all, so a large pull request drops its samples before its passes.
  const share = Math.floor(settings.passBudget / Math.max(1, input.totalParts));
  const samples = settings.concernPasses === "auto" ? Math.max(1, Math.min(settings.samples, Math.floor(share / concerns.length))) : settings.samples;
  for (let sample = 0; sample < samples; sample++) for (const kind of concerns) plan.push({ kind, sample });
  const allowExtra = settings.concernPasses !== "auto" || input.totalParts <= Math.max(1, Math.ceil(settings.passBudget / 2));
  if (allowExtra && settings.intentPass && input.description.trim() !== "") plan.push({ kind: "intent", sample: 0 });
  if (allowExtra && settings.fixRegressionPass && input.hasPriorFindings) plan.push({ kind: "fix_regression", sample: 0 });
  return plan;
}

/** Small seeded PRNG (mulberry32): a sample's order is reproducible, so traces and the eval cache replay. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffled<T>(items: readonly T[], next: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/**
 * The same rendered part with its files, and the hunks inside each file, in a different order: sample 1 reverses
 * both, later samples use a seeded shuffle. Line numbers and hunk contents are untouched, so anchors stay valid.
 * Sample 0 is the diff as chunked.
 */
export function reorderDiff(diff: string, sample: number): string {
  if (sample <= 0) return diff;
  const next = random(0x9e3779b9 ^ sample);
  const order = <T>(items: readonly T[]): T[] => (sample === 1 ? [...items].reverse() : shuffled(items, next));
  const files = diff.split(/(?=^### )/m).filter((f) => f !== "");
  const reordered = files.map((file) => {
    const [header = "", ...hunks] = file.split(/(?=^@@ )/m);
    return header + order(hunks).join("");
  });
  return order(reordered).join("");
}

/** Bounded prompts derived exclusively from changed lines. */
export function focusQuestions(diff: string): string[] {
  const changed = diff.split("\n").filter(s => /^(?: +\d+|\s*\d+ +) [+-]/.test(s) && !/[+-]\s*(?:\/\/|\*|#)/.test(s)).join("\n");
  const questions: string[] = [];
  if (/\b(?:return|throw|continue|break|abort|defer|finally)\b/.test(changed))
    questions.push("Which early exit skips cleanup, rollback or release? Trace the resource owner on that exit.");
  if (/\b(?:function|def|func|fn|interface|export|type|class)\s+\w+/.test(changed))
    questions.push("Which unchanged caller would receive a different value or lose a required guarantee?");
  if (/\b(?:await|Promise|retry|lock|mutex|transaction)\b/.test(changed))
    questions.push("Can a retry or concurrent transition repeat a side effect or commit stale state?");
  return questions.slice(0, 2);
}

/** Only concrete repository paths in explicit absence claims are suitable for deterministic checks. */
export function missingPaths(claim: string): string[] {
  const paths = new Set<string>();
  for (const sentence of claim.split(/[\n!?]|\.\s+/)) {
    const match = /(?:^|\s)(?:(file|path)\s+)?([`'"]?)((?:[\w.-]+\/)*[\w.-]+)\2\s+(?:does not exist|doesn't exist|is missing|is absent|was not found|is not present)\s*(?:[.,;:]|$)/i.exec(sentence);
    if (!match) continue;
    const [, label, quote, raw] = match;
    if (!raw) continue;
    const path = raw.replace(/^\.\//, "");
    if (path.split("/").some(x => x === ".." || x === ".")) continue;
    // Bare root filenames follow the same rules as repository lookups. An explicit
    // file or path reference also covers extensionless files without treating symbols as paths.
    const explicit = !!label || raw.startsWith("./");
    const qualified = path.includes("/") && (!!quote || /\.[\w-]+$/.test(path));
    if (explicit || qualified || isScannable(path)) paths.add(path);
  }
  return [...paths].slice(0, 3);
}


/** Ignore the commit label in the generated preamble, never hashes or whitespace in code. */
export async function inputDigest(diff: string, context: string, settings: unknown): Promise<string> {
  const stable = context.replace(/^(# Context pack — review part \d+ at )[a-f0-9]{12}\n/, "$1<revision>\n");
  const bytes = new TextEncoder().encode(JSON.stringify([diff, stable, settings]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
