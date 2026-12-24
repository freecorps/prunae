/**
 * Consulting regression memories during a review: which of them a pull request may undo, and what the verifier's answer
 * means. The selection is deterministic, so a pull request that touches none of the remembered lines costs no model call.
 *
 * ```text
 * memory (protection added)  + diff that removes its lines, and does not add them back anywhere ─┐
 * memory (faulty code gone)  + diff that adds most of its lines, and not by moving them ─────────┴▶ match
 *   match in the memory's file, or in another file under the same symbol ─▶ ≤ 3 per part ─▶ verifier ─▶ alert
 * ```
 */
import {
  changedHeadLines, decideVerification, diffFilePath, isTestPath, normalizeCodeLine, touchesChange, type DiffFile,
} from "@freecorps/prunae-core";
import { isCommentLine } from "../review/commentLine.ts";
import type { CritiqueDraft, ParsedVerdict } from "../review/critique.ts";

/** Pilot limit of memories verified per review part. */
export const MAX_MATCHES_PER_PART = 3;
/** Shorter lines (`return;`, `} else {`) are everywhere and identify nothing. */
const MIN_LINE_CHARS = 8;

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
}

export type RegressionStatus = "alert" | "cleared" | "inconclusive";

function telling(path: string, code: string): Set<string> {
  const lines = code.split("\n");
  return new Set(lines.flatMap((line, i) => {
    const text = normalizeCodeLine(line);
    const enough = text.replace(/\s/g, "").length >= MIN_LINE_CHARS && /[\p{L}\p{N}]/u.test(text);
    return enough && !isCommentLine(path, line, lines.slice(0, i)) ? [text] : [];
  }));
}

/** Memories whose lines the diff really undoes, the strongest first. Lines the diff only moves are not a match. */
export function regressionMatches<T extends RegressionProbe>(memories: readonly T[], files: readonly DiffFile[]): RegressionMatch<T>[] {
  const code = files.filter(file => !isTestPath(diffFilePath(file)));
  const net = new Map<string, number>();
  for (const line of code.flatMap(file => file.hunks.flatMap(hunk => hunk.lines))) {
    if (line.kind === "context") continue;
    const text = normalizeCodeLine(line.content);
    net.set(text, (net.get(text) ?? 0) + (line.kind === "add" ? 1 : -1));
  }
  const matches = memories.flatMap(memory => {
    const wanted = telling(memory.path, memory.code);
    const kind = memory.change === "added" ? "del" : "add";
    return code.flatMap((file): RegressionMatch<T>[] => {
      // Without a head file there is no line to point at, and the code that needed the protection left with it.
      if (file.status === "deleted") return [];
      const found = file.hunks.flatMap(hunk => hunk.lines.flatMap((line, i) => {
        const text = normalizeCodeLine(line.content);
        if (line.kind !== kind || !wanted.has(text) || (net.get(text) ?? 0) * (kind === "add" ? 1 : -1) <= 0) return [];
        const at = line.newLine ?? hunk.lines.slice(i).find(l => l.newLine !== null)?.newLine
          ?? hunk.lines.slice(0, i).reverse().find(l => l.newLine !== null)?.newLine ?? Math.max(1, hunk.newStart);
        return [{ text, content: line.content, line: at }];
      }));
      const first = found[0];
      if (!first) return [];
      const strength = new Set(found.map(f => f.text)).size / wanted.size;
      // One familiar line does not bring a longer faulty block back.
      if (kind === "add" && strength < 0.5) return [];
      const sourcePath = kind === "del" ? file.oldPath : file.newPath;
      return [{ memory, path: file.newPath, sourcePath, line: first.line, lines: found.map(f => f.content), strength,
        samePath: memory.path === file.oldPath || memory.path === file.newPath }];
    });
  });
  return matches.sort((a, b) => Number(b.samePath) - Number(a.samePath) || b.strength - a.strength);
}

/** One match per memory, and at most {@link MAX_MATCHES_PER_PART} per review part. Expects the strongest first. */
export function limitMatches<T extends RegressionProbe>(matches: readonly RegressionMatch<T>[], parts: readonly { files: readonly string[] }[]) {
  const seen = new Set<string>();
  const perPart = new Map<number, number>();
  return matches.filter(match => {
    const part = parts.findIndex(p => p.files.includes(match.path));
    const used = perPart.get(part) ?? 0;
    if (seen.has(match.memory.id) || used >= MAX_MATCHES_PER_PART) return false;
    seen.add(match.memory.id);
    perPart.set(part, used + 1);
    return true;
  });
}

/** The claim the verifier has to settle. */
export function regressionClaim({ memory, path, line, lines }: RegressionMatch): CritiqueDraft {
  const added = memory.change === "added";
  const where = `${memory.path}${memory.symbol ? ` (${memory.symbol})` : ""}`;
  return {
    id: memory.id, path, line, severity: "high", category: "correctness", confidence: 0.8,
    title: `Brings back a bug corrected after pull request #${memory.prNumber}`,
    body: [
      `Pull request #${memory.prNumber} shipped a bug, and commit ${memory.fixSha} corrected it. When the bug shows up: ${memory.condition}`,
      `The correction ${added ? "added this protection to" : "removed this faulty code from"} ${where}:\n${memory.code}`,
      `This pull request ${added ? "removes these lines of it" : "adds these lines of it again"}:\n${lines.join("\n")}`,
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
