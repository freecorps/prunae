/**
 * Finds functions a pull request adds that look like one the repository already has. Words only: no model, no index.
 *
 * Words are the parts of the identifiers in the code (`mapLimited` → `map`, `limited`), without comments and strings. A
 * pair is alike when most of the rarer words on both sides are the same. That only picks what is worth a closer look:
 * whether one function can replace the other is for the verifier to say.
 */
import { detectLanguage, extractSymbols, isTestPath, maskSource, sliceLines } from "./symbols.ts";
import type { DiffFile } from "./types.ts";

export interface FunctionSource {
  name: string;
  path: string;
  line: number;
  endLine: number;
}

interface Words {
  counts: ReadonlyMap<string, number>;
  total: number;
}

export interface FunctionRecord extends FunctionSource, Words {
  /** Names it calls, without its own and without methods (`x.name()`). */
  calls: ReadonlySet<string>;
}

/** Shorter functions are too common to compare; longer ones too long to read side by side. */
const MIN_LINES = 4;
const MIN_WORDS = 12;
const MAX_LINES = 120;

function wordsOf(masked: string): Words {
  const counts = new Map<string, number>();
  let total = 0;
  for (const [word] of masked.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2").toLowerCase().matchAll(/\p{L}{2,}/gu)) {
    counts.set(word, (counts.get(word) ?? 0) + 1);
    total++;
  }
  return { counts, total };
}

function callsOf(masked: string, own: string): Set<string> {
  const calls = new Set([...masked.matchAll(/(?<![.\p{L}\p{N}_$])([\p{L}_$][\p{L}\p{N}_$]*)\s*(?:<[^()]{0,200}>\s*)?\(/gu)].map(m => m[1]!));
  calls.delete(own);
  return calls;
}

/**
 * The functions of a file worth comparing. Methods are left out, since implementing an interface repeats its shape by design,
 * and so are functions inside others, which nobody else can call.
 */
export function comparableFunctions(source: string, path: string): FunctionRecord[] {
  const language = detectLanguage(path);
  if (language === "unknown" || isTestPath(path)) return [];
  const text = source.replace(/\r\n?/g, "\n");
  const masked = maskSource(text, language);
  return extractSymbols(text, path, language).flatMap(symbol => {
    const lines = symbol.endLine - symbol.startLine + 1;
    if (symbol.kind !== "function" || symbol.depth > 0 || lines < MIN_LINES || lines > MAX_LINES) return [];
    const body = sliceLines(masked, symbol.startLine, symbol.endLine);
    const words = wordsOf(body);
    return words.total < MIN_WORDS ? [] : [{ name: symbol.name, path, line: symbol.startLine, endLine: symbol.endLine, calls: callsOf(body, symbol.name), ...words }];
  });
}

/** Lines a file's diff adds, at head. */
function addedLines(file: DiffFile): Set<number> {
  return new Set(file.hunks.flatMap(hunk => hunk.lines.flatMap(l => l.kind === "add" && l.newLine !== null ? [l.newLine] : [])));
}

/**
 * The functions of a head file that the diff adds. One that was only edited is not new. A few lines may be old: a diff often
 * matches a closing brace or a common line with one that was there before.
 */
export function newFunctions(source: string, file: DiffFile): FunctionRecord[] {
  const added = addedLines(file);
  return comparableFunctions(source, file.newPath).filter(f => {
    let old = 0;
    for (let line = f.line; line <= f.endLine; line++) if (!added.has(line)) old++;
    return added.has(f.line) && old <= (f.endLine - f.line + 1) / 4;
  });
}

export interface RepeatCandidate {
  added: FunctionRecord;
  existing: FunctionSource;
  /** 0 to 1. */
  score: number;
}

/** Collects the repository's functions, file by file, and keeps only what the added ones may repeat. */
export class RepeatFinder {
  readonly #added: readonly FunctionRecord[];
  readonly #wanted: ReadonlySet<string>;
  readonly #frequency = new Map<string, number>();
  #functions = 0;
  readonly #kept: { added: FunctionRecord; existing: FunctionRecord }[] = [];

  constructor(added: readonly FunctionRecord[]) {
    this.#added = added;
    this.#wanted = new Set(added.flatMap(f => [...f.counts.keys()]));
  }

  /** `path` at head. */
  add(source: string, path: string): void {
    for (const found of comparableFunctions(source, path)) {
      this.#functions++;
      for (const word of found.counts.keys()) if (this.#wanted.has(word)) this.#frequency.set(word, (this.#frequency.get(word) ?? 0) + 1);
      if (this.#added.some(f => f.path === path && f.line === found.line)) continue;
      for (const added of this.#added) {
        // One that calls the other reuses it.
        if (added.calls.has(found.name) || found.calls.has(added.name)) continue;
        if (overlap(added, found, () => 1) >= PLAIN_FLOOR) this.#kept.push({ added, existing: found });
      }
    }
  }

  /** The closest existing function of each added one, strongest first. */
  candidates(minimum = REPEAT_MIN_SCORE): RepeatCandidate[] {
    const weight = (word: string) => Math.log(1 + this.#functions / (1 + (this.#frequency.get(word) ?? 0)));
    const best = new Map<FunctionRecord, RepeatCandidate>();
    for (const { added, existing } of this.#kept) {
      const score = overlap(added, existing, weight);
      if (score >= minimum && score > (best.get(added)?.score ?? 0)) {
        const { name, path, line, endLine } = existing;
        best.set(added, { added, existing: { name, path, line, endLine }, score });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score || a.added.path.localeCompare(b.added.path) || a.added.line - b.added.line);
  }
}

/** Below this share of plain words in common, no weighting makes a pair worth keeping in memory. */
const PLAIN_FLOOR = 0.35;
/** Chosen on 75 pull requests of Prunae itself: known repetitions scored 0.56 to 0.95, and 16 of them had a pair this close. */
export const REPEAT_MIN_SCORE = 0.5;

/** Weighted Dice coefficient of two bags of words. */
function overlap(a: Words, b: Words, weight: (word: string) => number): number {
  let shared = 0;
  let sum = 0;
  for (const [word, count] of a.counts) {
    const w = weight(word);
    sum += w * count;
    shared += w * Math.min(count, b.counts.get(word) ?? 0);
  }
  for (const [word, count] of b.counts) sum += weight(word) * count;
  return sum > 0 ? (2 * shared) / sum : 0;
}
