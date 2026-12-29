/** The code a finding points at, cut from the diff its review read (`findings:snippet`, for the dashboard's card). */
import type { DiffFile } from "@freecorps/prunae-core";
import { redactText } from "./trace.ts";

export interface FindingSnippet {
  /** Head-side lines, with credentials redacted. */
  code: string;
  startLine: number;
}

const MARGIN = 4;
const MAX_LINES = 40;

/** Head-side lines around `[line, endLine]`, within the hunk that holds `line`. `null` when the diff does not show it. */
export function findingSnippet(file: DiffFile | undefined, line: number, endLine = line): FindingSnippet | null {
  for (const hunk of file?.hunks ?? []) {
    const head = hunk.lines.filter((l) => l.newLine !== null);
    if (!head.some((l) => l.newLine === line)) continue;
    const from = line - MARGIN;
    const shown = head.filter((l) => l.newLine! >= from && l.newLine! <= Math.max(line, endLine) + MARGIN).slice(0, MAX_LINES);
    return { code: redactText(shown.map((l) => l.content).join("\n")), startLine: shown[0]!.newLine! };
  }
  return null;
}
