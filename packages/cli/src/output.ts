import type { LocalReviewFinding, LocalReviewResult } from "@freecorps/prunae-core";
import type { LocalChanges } from "./git.ts";

/** Text from the server, a model or a file name, without characters that could drive the terminal. */
export function plain(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "\uFFFD");
}

const line = (text: string) => plain(text).replace(/\s+/g, " ").trim();
const volume = (bytes: number) => (bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`);

export function describeChanges(changes: LocalChanges, bytes: number, destination: string): string {
  const out = [`Destination: ${line(destination)}`, `Base commit: ${changes.baseSha.slice(0, 12)}`, `Files to send: ${changes.files.length} (${volume(bytes)})`];
  for (const file of changes.files) out.push(`  ${line(file.path)}  +${file.additions} -${file.deletions}`);
  if (changes.leftOut.length > 0) {
    out.push(`Left out: ${changes.leftOut.length}`);
    for (const file of changes.leftOut) out.push(`  ${line(file.path)}  (${file.reason})`);
  }
  for (const glob of changes.unusedExcludes) out.push(`Warning: --exclude ${line(glob)} matches no changed file. Globs are case-sensitive and start at the repository root.`);
  if (changes.untracked > 0) out.push(`Not tracked by Git, so not sent: ${changes.untracked} file(s). Use git add to include them.`);
  if (!changes.baseIsPushed) out.push("Warning: no remote branch has the base commit, so the review may be partial. Push it or use --base <pushed branch>.");
  return out.join("\n");
}

function renderFinding(finding: LocalReviewFinding): string {
  const body = plain(finding.body).trim().split("\n").map(text => (text === "" ? "" : `  ${text}`)).join("\n");
  const suggestion = finding.suggestion ? `\n  Suggestion:\n${plain(finding.suggestion).split("\n").map(text => `    ${text}`).join("\n")}` : "";
  return `${finding.severity.toUpperCase()}  ${line(finding.path)}:${finding.line}  ${line(finding.title)}\n${body}${suggestion}`;
}

export function renderResult(result: LocalReviewResult): string {
  const sections: string[] = [];
  const list = (title: string, findings: readonly LocalReviewFinding[]) => {
    if (findings.length > 0) sections.push([`${title} (${findings.length})`, ...findings.map(renderFinding)].join("\n\n"));
  };
  list("Findings", result.findings);
  list("Needs a human look", result.needsHumanLook);
  list("Already there before these changes", result.preExisting);
  if (result.notReviewed.length > 0) sections.push(["Not reviewed:", ...result.notReviewed.map(path => `  ${line(path)}`)].join("\n"));
  if (result.limitations.length > 0) sections.push(["Limitations:", ...result.limitations.map(text => `  ${line(text)}`)].join("\n"));
  const reviewed = `${result.filesReviewed} of ${result.filesChanged} files reviewed`;
  sections.push(result.coverage === "partial" ? `Incomplete review: ${reviewed}. This is not an approval.`
    : result.findings.length === 0 ? `No findings. ${reviewed}.` : `${reviewed}.`);
  return sections.join("\n\n");
}
