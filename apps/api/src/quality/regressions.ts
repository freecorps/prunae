/**
 * Consulting regression memories during a review: which of them a pull request may undo, and what the verifier's answer
 * means. The selection is deterministic, so a pull request that touches none of the remembered lines costs no model call.
 *
 * ```text
 * memory (protection added)  + file that removes its lines, and does not add them back ─┐
 * memory (faulty code gone)  + file that adds most of its lines, and not by moving them ─┴▶ match
 *   match in the memory's file, or in another file under the same symbol ─▶ ≤ 3 per part ─▶ verifier ─▶ alert
 *                                                                          the rest, or GitHub silent ─▶ unsettled
 * ```
 */
import {
  changedHeadLines, decideVerification, diffFilePath, isTestPath, normalizeCodeLine, touchesChange, type DiffFile,
} from "@freecorps/prunae-core";
import type { CritiqueDraft, ParsedVerdict } from "../review/critique.ts";
import { isTellingLine } from "./corrections.ts";

/** Pilot limit of memories verified per review part. */
export const MAX_MATCHES_PER_PART = 3;

export interface RegressionProbe {
  id: string;
  prNumber: number;
  fixSha: string;
  path: string;
  symbol: string;
  change: "added" | "removed";
  code: string;
  condition: string;
}

export interface RegressionMatch<T extends RegressionProbe = RegressionProbe> {
  memory: T;
  /** Head path of the changed file. */
  path: string;
  /** Path the first matching line has on its own side of the diff. */
  sourcePath: string;
  /** Changed head line: the line added, or where the removed one used to be. */
  line: number;
  /** The matching lines, as the diff has them. */
  lines: string[];
  /** Share of the remembered lines this file removes (or brings back). */
  strength: number;
  /** Found in the remembered file. Otherwise it only counts under the same symbol. */
  samePath: boolean;
  /** Other files where the diff does the opposite with the same lines: a move, or only a line that looks alike. */
  elsewhere: string[];
}

export type RegressionStatus = "alert" | "cleared" | "inconclusive";

function telling(path: string, code: string): Set<string> {
  const lines = code.split("\n");
  return new Set(lines.flatMap((line, i) => isTellingLine(path, line, lines.slice(0, i)) ? [normalizeCodeLine(line)] : []));
}

/** How many more times a file adds each line than it removes it. */
function netLines(file: DiffFile): Map<string, number> {
  const net = new Map<string, number>();
  for (const line of file.hunks.flatMap(hunk => hunk.lines)) {
    if (line.kind === "context") continue;
    const text = normalizeCodeLine(line.content);
    net.set(text, (net.get(text) ?? 0) + (line.kind === "add" ? 1 : -1));
  }
  return net;
}

/** Telling lines a file must take over from a deleted one, and the share of them, to be where its code went. */
const MIN_SHARED_LINES = 3;
const MIN_SHARED_RATIO = 0.2;

/** The file that took over most of a deleted file's code: a move that changed too much for Git to call it a rename. */
function successor(deleted: DiffFile, files: readonly DiffFile[], nets: ReadonlyMap<DiffFile, Map<string, number>>): DiffFile | null {
  const lines = telling(deleted.oldPath, deleted.hunks.flatMap(hunk => hunk.lines.map(line => line.content)).join("\n"));
  let best: { file: DiffFile; shared: number } | null = null;
  for (const file of files) {
    if (file.status === "deleted") continue;
    const shared = [...lines].filter(line => (nets.get(file)?.get(line) ?? 0) > 0).length;
    if (shared >= Math.max(MIN_SHARED_LINES, lines.size * MIN_SHARED_RATIO) && shared > (best?.shared ?? 0)) best = { file, shared };
  }
  return best?.file ?? null;
}

/** Where a line deleted with its file would be in the successor: after the last line above it that made the move. */
function successorLine(deleted: DiffFile, index: number, file: DiffFile): number {
  const above = deleted.hunks.flatMap(hunk => hunk.lines).slice(0, index).map(line => normalizeCodeLine(line.content));
  const added = new Map(file.hunks.flatMap(hunk => hunk.lines).flatMap(line =>
    line.kind === "add" && line.newLine !== null ? [[normalizeCodeLine(line.content), line.newLine] as const] : []));
  for (const text of above.reverse()) {
    const at = added.get(text);
    if (at !== undefined && isTellingLine(file.newPath, text, [])) return at;
  }
  return Math.min(...added.values());
}

/**
 * Memories whose lines the diff undoes, the strongest first. Lines moved within a file are not a match. The same lines
 * in another file may be a move or a coincidence, so they are left for the verifier to tell.
 */
export function regressionMatches<T extends RegressionProbe>(memories: readonly T[], files: readonly DiffFile[]): RegressionMatch<T>[] {
  const code = files.filter(file => !isTestPath(diffFilePath(file)));
  const nets = new Map(code.map(file => [file, netLines(file)]));
  const successors = new Map(code.flatMap(file => {
    const next = file.status === "deleted" ? successor(file, code, nets) : null;
    return next ? [[file, next] as const] : [];
  }));
  const matches = memories.flatMap(memory => {
    const wanted = telling(memory.path, memory.code);
    const kind = memory.change === "added" ? "del" : "add";
    const sign = kind === "add" ? 1 : -1;
    return code.flatMap((file): RegressionMatch<T>[] => {
      // Without a head file there is no line to point at, and the code that needed the protection left with it,
      // unless most of that code is now in another file.
      const next = successors.get(file);
      if (file.status === "deleted" && (!next || kind === "add")) return [];
      const found = file.hunks.flatMap(hunk => hunk.lines.flatMap((line, i) => {
        const text = normalizeCodeLine(line.content);
        if (line.kind !== kind || !wanted.has(text) || (nets.get(file)?.get(text) ?? 0) * sign <= 0) return [];
        // A deleted file has one hunk, so `i` is the line's place in it.
        if (next) return (nets.get(next)?.get(text) ?? 0) > 0 ? [] : [{ text, content: line.content, line: successorLine(file, i, next) }];
        const at = line.newLine ?? hunk.lines.slice(i).find(l => l.newLine !== null)?.newLine
          ?? hunk.lines.slice(0, i).reverse().find(l => l.newLine !== null)?.newLine ?? Math.max(1, hunk.newStart);
        return [{ text, content: line.content, line: at }];
      }));
      const first = found[0];
      if (!first) return [];
      const strength = new Set(found.map(f => f.text)).size / wanted.size;
      // One familiar line does not bring a longer faulty block back.
      if (kind === "add" && strength < 0.5) return [];
      const elsewhere = code.filter(other => other !== file && found.some(f => (nets.get(other)?.get(f.text) ?? 0) * sign < 0)).map(diffFilePath);
      const sourcePath = kind === "del" ? file.oldPath : file.newPath;
      return [{ memory, path: (next ?? file).newPath, sourcePath, line: first.line, lines: found.map(f => f.content), strength,
        samePath: memory.path === file.oldPath || memory.path === file.newPath, elsewhere }];
    });
  });
  return matches.sort((a, b) => Number(b.samePath) - Number(a.samePath) || a.elsewhere.length - b.elsewhere.length || b.strength - a.strength);
}

/**
 * One match per memory, and at most {@link MAX_MATCHES_PER_PART} per review part. Expects the strongest first.
 * `skipped` has the strongest match of each memory the limit left out: nobody checked those, so they are not clean. A
 * weaker match in a part with room does not stand in for it: clearing that one says nothing about the strongest.
 */
export function limitMatches<T extends RegressionProbe>(matches: readonly RegressionMatch<T>[], parts: readonly { files: readonly string[] }[]) {
  const seen = new Set<string>();
  const perPart = new Map<number, number>();
  const kept: RegressionMatch<T>[] = [];
  const skipped: RegressionMatch<T>[] = [];
  for (const match of matches) {
    if (seen.has(match.memory.id)) continue;
    seen.add(match.memory.id);
    const part = parts.findIndex(p => p.files.includes(match.path));
    const used = perPart.get(part) ?? 0;
    if (used >= MAX_MATCHES_PER_PART) {
      skipped.push(match);
      continue;
    }
    perPart.set(part, used + 1);
    kept.push(match);
  }
  return { kept, skipped };
}

/** The claim the verifier has to settle. */
export function regressionClaim({ memory, path, sourcePath, line, lines, elsewhere }: RegressionMatch): CritiqueDraft {
  const added = memory.change === "added";
  const where = `${memory.path}${memory.symbol ? ` (${memory.symbol})` : ""}`;
  return {
    id: memory.id, path, line, severity: "high", category: "correctness", confidence: 0.8,
    title: `Brings back a bug corrected after pull request #${memory.prNumber}`,
    body: [
      `Pull request #${memory.prNumber} shipped a bug, and commit ${memory.fixSha} corrected it. When the bug shows up: ${memory.condition}`,
      `The correction ${added ? "added this protection to" : "removed this faulty code from"} ${where}:\n${memory.code}`,
      `This pull request ${added ? "removes these lines of it" : "adds these lines of it again"}:\n${lines.join("\n")}`,
      ...(sourcePath !== path ? [`${sourcePath} is gone, and its code is now in ${path}. Judge the code there.`] : []),
      ...(elsewhere.length ? [`It also ${added ? "adds" : "removes"} the same lines in ${elsewhere.slice(0, 5).join(", ")}. Look there: ${added
        ? "it is a move only when that copy still protects this path" : "it is a move only when the failure already happened there"}.`] : []),
      "Confirm only when that same failure can happen at the new head. Refute when the protection moved to a place that " +
      "still covers this path, when an equivalent one replaced it, or when the code that needed it is gone.",
    ].join("\n\n"),
  };
}

/** What a verdict means for the memory. An alert needs a confirmed failure decided by lines this diff changed. */
export function regressionStatus(verdict: ParsedVerdict | undefined, files: readonly DiffFile[]): RegressionStatus {
  if (!verdict) return "inconclusive";
  const { disposition, why } = decideVerification({ severity: "high", category: "correctness", confidence: 0.8 }, verdict);
  // Failing the same way at the base means this pull request did not bring it back.
  if (disposition === "pre_existing" || (disposition === "drop" && why !== "undetermined")) return "cleared";
  const inChange = verdict.decidingLines.some(({ path, line }) => {
    const file = files.find(f => f.newPath === path);
    return file !== undefined && touchesChange(changedHeadLines(file), line);
  });
  return disposition === "post" && inChange ? "alert" : "inconclusive";
}
