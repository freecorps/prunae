/**
 * Review verdict and the Markdown Prunae posts to GitHub.
 *
 * Verdict, in order of precedence:
 * - `partial`          any changed file went unread (a failed part): an incomplete review never approves;
 * - `request_changes`  any posted finding, or any still-open finding carried forward from an earlier round, is
 *                      `critical` or `high`;
 * - `comment`          posted (or carried-forward) findings are all `medium` / `low` / `info`;
 * - `approve`          nothing posted, nothing still open from earlier rounds, and every file was read.
 *
 * Formatters are deliberately low-noise: one severity badge, the defect in a sentence, the explanation, an optional
 * committable suggestion, and the other locations of the same root cause. Nothing else.
 */
import type { FindingLocation } from "./grouping.ts";
import { SEVERITIES, type CritiqueGrade, type Severity, type Verdict } from "./types.ts";

export type SeverityCounts = Record<Severity, number>;

export interface VerdictInput {
  incomplete?: boolean;
  /** Every finding the review posts (inline, overflow or summary-only), duplicates already removed. */
  findings: readonly { severity: Severity }[];
  /** Files that could not be reviewed (failed parts). */
  filesSkipped: number;
  /** Findings posted in earlier rounds of the same PR that are still open (not re-posted by this review). */
  carriedForward?: readonly { severity: Severity }[];
}

export interface VerdictResult {
  verdict: Verdict;
  /** Posted `critical` + `high` findings, plus still-open blocking findings carried forward from earlier rounds. */
  blocking: number;
  /** Findings posted by this review. */
  total: number;
  counts: SeverityCounts;
  /** Still-open findings carried forward from earlier rounds (present only when there are any). */
  carried?: number;
  /** Of `carried`, how many are `critical` / `high`. */
  carriedBlocking?: number;
}

export const BLOCKING_SEVERITIES: readonly Severity[] = ["critical", "high"];

export function emptySeverityCounts(): SeverityCounts {
  return { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
}

export function computeVerdict(input: VerdictInput): VerdictResult {
  const counts = emptySeverityCounts();
  for (const f of input.findings) counts[f.severity] += 1;
  const carried = input.carriedForward ?? [];
  const carriedBlocking = carried.filter((f) => BLOCKING_SEVERITIES.includes(f.severity)).length;
  const blocking = counts.critical + counts.high + carriedBlocking;
  const total = input.findings.length;
  const verdict: Verdict =
    input.incomplete || input.filesSkipped > 0
      ? "partial"
      : blocking > 0
        ? "request_changes"
        : total > 0 || carried.length > 0
          ? "comment"
          : "approve";
  const result: VerdictResult = { verdict, blocking, total, counts };
  if (carried.length > 0) {
    result.carried = carried.length;
    result.carriedBlocking = carriedBlocking;
  }
  return result;
}

/** GitHub review event. A `partial` review is posted as a plain comment (its summary says what was not read). */
export function reviewEventFor(verdict: Verdict): "APPROVE" | "COMMENT" | "REQUEST_CHANGES" {
  return verdict === "approve" ? "APPROVE" : verdict === "request_changes" ? "REQUEST_CHANGES" : "COMMENT";
}

/**
 * Any open finding (including info and low) fails the GitHub check, even on partial reviews.
 * With no findings, only complete coverage is green. Severity controls the review event separately.
 */
export function checkConclusionFor(result: Pick<VerdictResult, "verdict" | "total" | "carried">): "success" | "neutral" | "failure" {
  if (result.total > 0 || (result.carried ?? 0) > 0) return "failure";
  return result.verdict === "approve" ? "success" : "neutral";
}

export const VERDICT_LABELS: Readonly<Record<Verdict, string>> = {
  approve: "No issues found",
  comment: "Comments",
  request_changes: "Changes requested",
  partial: "Partial review",
};

export const SEVERITY_BADGES: Readonly<Record<Severity, string>> = {
  critical: "🛑 Critical",
  high: "🔴 High",
  medium: "🟠 Medium",
  low: "🟡 Low",
  info: "🔵 Info",
};

/** `2 high, 1 medium`; empty string when there are none. */
export function formatSeverityCounts(counts: SeverityCounts): string {
  return SEVERITIES.filter((s) => counts[s] > 0)
    .map((s) => `${counts[s]} ${s}`)
    .join(", ");
}

/** One-line check-run title, e.g. `Changes requested · 3 findings (1 high, 2 medium)`. */
export function verdictTitle(result: VerdictResult): string {
  const label = VERDICT_LABELS[result.verdict];
  const carried = result.carried !== undefined && result.carried > 0 ? ` · ${result.carried} still open from earlier rounds` : "";
  if (result.total === 0) return `${label}${carried}`;
  return `${label} · ${result.total} finding${result.total === 1 ? "" : "s"} (${formatSeverityCounts(result.counts)})${carried}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown helpers
// ---------------------------------------------------------------------------------------------------------------

/** Wraps code in a fence longer than any backtick run inside it. */
export function fenceCode(code: string, info = ""): string {
  const longestRun = Math.max(0, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const body = code.endsWith("\n") ? code : `${code}\n`;
  return `${fence}${info}\n${body}${fence}`;
}

/** Inline code span that survives backticks in the text. */
export function inlineCode(text: string): string {
  const longestRun = Math.max(0, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length));
  const ticks = "`".repeat(longestRun + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** `path:12` or `path:12-14`. */
export function formatLocation(location: FindingLocation): string {
  const range = location.endLine !== undefined && location.endLine > location.line ? `${location.line}-${location.endLine}` : `${location.line}`;
  return `${location.path}:${range}`;
}

/** Collapses whitespace and cuts at a word boundary. */
export function excerpt(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------------------------------------------
// Inline comment
// ---------------------------------------------------------------------------------------------------------------

export interface InlineCommentInput {
  severity: Severity;
  category: string;
  title: string;
  body: string;
  critiqueGrade?: CritiqueGrade;
  suggestion?: string;
  /** Other locations of the same root cause. */
  alsoAt?: readonly FindingLocation[];
}

export interface InlineCommentOptions {
  /**
   * Render `suggestion` as a committable ```` ```suggestion ```` block. Only correct when the comment sits exactly on
   * the lines the suggestion replaces; otherwise it is shown as a plain code block. Default true.
   */
  committableSuggestion?: boolean;
  /** At most this many `Also at` locations are listed; the rest are counted. Default 10. */
  maxAlsoAt?: number;
}

/** GitHub renders entities literally in code. Only escape HTML openers in prose. */
function escapeMarkup(text: string): string {
  let fence = "";
  return text.split("\n").map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = "";
      return line;
    }
    if (marker?.[1] && !(marker[1].startsWith("`") && marker[2]?.includes("`"))) {
      fence = marker[1];
      return line;
    }
    // A span needs a closing run of exactly the same length. An unmatched tick protects nothing.
    return line.replace(/(?<![\\`])(`+)(?!`).*?(?<!`)\1(?!`)|<(?=[a-z!/?])/gi,
      token => token === "<" ? "&lt;" : token);
  }).join("\n");
}

export function formatInlineComment(input: InlineCommentInput, options: InlineCommentOptions = {}): string {
  const [icon, level] = SEVERITY_BADGES[input.severity].split(" ");
  const title = escapeMarkup(oneLine(input.title));
  const meta = [level, escapeMarkup(oneLine(input.category))];
  if (input.critiqueGrade === "proven") meta.push("verified");
  const parts = [`${icon} **${title}**\n\n<sub>${meta.filter(Boolean).join(" · ")}</sub>`];
  const body = escapeMarkup(input.body.trim());
  const [impact = "", ...repair] = body.split(/\r?\n(?:\r?\n)*\*\*[ \t]*Suggested[ \t]+fix[ \t]*\*\*[ \t]*/i);
  if (impact && oneLine(impact) !== title) {
    if (impact.length > 420) {
      // Fold only plain prose at an unambiguous boundary. Keep Markdown and abbreviations intact.
      const lead = impact.match(/^([^\n`*_[<>]{30,240}?[.!?])\s+(?=[A-Z])/u)?.[1];
      if (lead && !/(?:[a-z]\.[a-z]|\d|Mr|Dr|etc|vs)\.$/i.test(lead)) {
        parts.push(lead, `<details>\n<summary>Details</summary>\n\n${impact.slice(lead.length).trim()}\n\n</details>`);
      } else parts.push(impact);
    } else parts.push(impact);
  }
  if (repair.length) parts.push(`**Suggested fix** ${repair.join(" ")}`);
  if (input.suggestion !== undefined && input.suggestion.trim() !== "") {
    parts.push(
      options.committableSuggestion === false
        ? `Suggested change:\n\n${fenceCode(input.suggestion)}`
        : fenceCode(input.suggestion, "suggestion"),
    );
  }
  const alsoAt = input.alsoAt ?? [];
  if (alsoAt.length > 0) {
    const max = Math.max(1, options.maxAlsoAt ?? 10);
    const listed = alsoAt.slice(0, max).map((l) => inlineCode(formatLocation(l)));
    const more = alsoAt.length - listed.length;
    parts.push(`Also at: ${listed.join(", ")}${more > 0 ? `, and ${more} more` : ""}`);
  }
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------------------------------------------
// Review summary
// ---------------------------------------------------------------------------------------------------------------

export interface SummaryFinding extends FindingLocation {
  severity: Severity;
  title: string;
  body?: string;
  /** Number of further locations of the same root cause. */
  moreLocations?: number;
}

export interface ReviewSummaryInput {
  verdict: VerdictResult;
  filesChanged: number;
  filesReviewed: number;
  filesSkipped: number;
  /** Files excluded by filters (lockfiles, generated, vendored…). */
  filesExcluded?: number;
  /** Findings posted as inline comments. */
  inlineCount: number;
  /** Anchored findings over the inline-comment cap. */
  overflow?: readonly SummaryFinding[];
  /** Findings whose location is outside the diff. */
  unanchored?: readonly SummaryFinding[];
  /** Paths that could not be reviewed. */
  skippedFiles?: readonly string[];
  /** A short walkthrough of the change. */
  walkthrough?: string;
  /** Deterministic blast-radius section (Mermaid diagram + changed-files table), rendered after the walkthrough. */
  blastRadius?: string;
  /** Set when only the commits pushed since an earlier reviewed head were reviewed. */
  incremental?: { fromSha: string; toSha: string };
  /** Findings posted in earlier rounds that are still open; listed, never re-posted. */
  carriedForward?: readonly SummaryFinding[];
  /**
   * Serious drafts self-critique could not grade: not confirmed, so never inline comments, but too important to
   * withhold silently. Listed under "Needs a human look".
   */
  needsHumanLook?: readonly SummaryFinding[];
  /**
   * Defects the verifier confirmed in code this PR did not introduce. Informational: never inline, never counted in
   * the verdict. Listed under "Pre-existing issues".
   */
  preExisting?: readonly SummaryFinding[];
  /** Operational notes (stages left out, verification that ran out of time…), shown collapsed. */
  diagnostics?: readonly string[];
  /** Cap on summary-only findings listed. Default 30. */
  maxListed?: number;
}

function summaryFindingLine(f: SummaryFinding): string {
  const more = f.moreLocations !== undefined && f.moreLocations > 0 ? ` (+${f.moreLocations} more location${f.moreLocations === 1 ? "" : "s"})` : "";
  const head = `- **${SEVERITY_BADGES[f.severity]}** ${inlineCode(formatLocation(f))} — ${escapeMarkup(oneLine(f.title))}${more}`;
  const detail = f.body !== undefined && f.body.trim() !== "" && oneLine(f.body) !== oneLine(f.title) ? `\n  ${escapeMarkup(excerpt(f.body))}` : "";
  return head + detail;
}

function findingList(title: string, findings: readonly SummaryFinding[], max: number): string {
  const listed = findings.slice(0, max).map(summaryFindingLine);
  const rest = findings.length - listed.length;
  if (rest > 0) listed.push(`- …and ${rest} more`);
  return `### ${title}\n\n${listed.join("\n")}`;
}

/** The review body: verdict, coverage, findings that are not inline comments, unread files and diagnostics. */
export function formatReviewSummary(input: ReviewSummaryInput): string {
  const { verdict } = input;
  const sections: string[] = [`## Prunae review: ${VERDICT_LABELS[verdict.verdict]}`];

  if (verdict.verdict === "partial") {
    sections.push(input.filesSkipped === 0 ? "> [!WARNING]\n> Verification incomplete. Approval withheld." :
      `> [!WARNING]\n> Partial review: ${input.filesSkipped} of ${input.filesChanged} changed file${input.filesChanged === 1 ? "" : "s"} could not be reviewed. This review is not an approval.`,
    );
  }

  const coverage = [`**Coverage:** ${input.filesReviewed}/${input.filesChanged} files reviewed`];
  if (input.filesSkipped > 0) coverage.push(`${input.filesSkipped} not reviewed`);
  if (input.filesExcluded !== undefined && input.filesExcluded > 0) coverage.push(`${input.filesExcluded} excluded by filters`);
  const findingsLine =
    verdict.total === 0
      ? `**Findings:** ${input.incremental || (input.carriedForward?.length ?? 0) > 0 ? "none new" : "none"}`
      : `**Findings:** ${verdict.total} (${formatSeverityCounts(verdict.counts)}), ${input.inlineCount} as inline comment${input.inlineCount === 1 ? "" : "s"}`;
  const head = [coverage.join(" · "), findingsLine];
  if (input.incremental) {
    head.unshift(
      `**Scope:** incremental — only the commits pushed since ${inlineCode(input.incremental.fromSha.slice(0, 7))} (last reviewed) up to ${inlineCode(input.incremental.toSha.slice(0, 7))}`,
    );
  }
  sections.push(head.join("\n"));

  const walkthrough = input.walkthrough?.trim();
  if (walkthrough) sections.push(walkthrough);
  const blastRadius = input.blastRadius?.trim();


  const max = Math.max(1, input.maxListed ?? 30);
  if (input.carriedForward && input.carriedForward.length > 0) {
    sections.push(findingList("Carried-forward open findings from earlier rounds", input.carriedForward, max));
  }
  if (input.needsHumanLook && input.needsHumanLook.length > 0) {
    const list = findingList("Needs a human look", input.needsHumanLook, max);
    const [title = "", ...rest] = list.split("\n\n");
    sections.push([title, "The verifier could not confirm or refute these drafts, so they are not posted as comments. Please check them by hand.", ...rest].join("\n\n"));
  }
  if (input.unanchored && input.unanchored.length > 0) sections.push(findingList("Outside the diff", input.unanchored, max));
  if (input.preExisting && input.preExisting.length > 0) {
    const list = findingList("Pre-existing issues", input.preExisting, max);
    const [title = "", ...rest] = list.split("\n\n");
    sections.push([title, "Confirmed in code this pull request did not introduce. Not counted in the verdict.", ...rest].join("\n\n"));
  }
  if (input.overflow && input.overflow.length > 0) sections.push(findingList("More findings", input.overflow, max));

  if (input.skippedFiles && input.skippedFiles.length > 0) {
    const listed = input.skippedFiles.slice(0, max).map((p) => `- ${inlineCode(p)}`);
    if (input.skippedFiles.length > max) listed.push(`- …and ${input.skippedFiles.length - max} more`);
    sections.push(`### Not reviewed\n\n${listed.join("\n")}`);
  }

  if (blastRadius) sections.push(`<details>\n<summary>Change map and files</summary>\n\n${blastRadius}\n\n</details>`);
  if (input.diagnostics && input.diagnostics.length > 0) {
    sections.push(`<details>\n<summary>Diagnostics</summary>\n\n${input.diagnostics.map((d) => `- ${oneLine(d)}`).join("\n")}\n\n</details>`);
  }
  return sections.join("\n\n");
}
