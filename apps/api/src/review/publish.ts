/**
 * Publication plan: turns the findings that survived self-critique into one GitHub review and one check-run update.
 *
 * ```text
 * survivors ─► dedupeFindings (overlapping drafts of parts, whole-PR pass, security pass → strongest one)
 *           ─► groupFindings (one root cause → one primary comment + "Also at")
 *           ─► mapCommentLocation per group (exact / snapped → inline; unmapped → summary)
 *           ─► partitionForPublishing (≤ maxInlineComments inline, the rest listed in the summary)
 *           ─► computeVerdict over every posted finding (+ filesSkipped)
 *           ─► review body, inline comment bodies, check-run summary + annotations — all redacted
 * ```
 *
 * Pure: no I/O. The pipeline's `publish` step submits the plan and persists the outcome.
 */
import {
  alsoAtLocations,
  buildDiffLineIndex,
  checkConclusionFor,
  computeVerdict,
  dedupeFindings,
  excerpt,
  formatInlineComment,
  formatLocation,
  formatReviewSummary,
  groupFindings,
  groupMembers,
  lookupFile,
  mapCommentLocation,
  partitionForPublishing,
  reviewEventFor,
  verdictTitle,
  DEFAULT_MAX_INLINE_COMMENTS,
  type DiffFile,
  type DiffLineIndex,
  type DiffSide,
  type DuplicateLink,
  type FindingGroup,
  type GroupableFinding,
  type MappedLocation,
  type Severity,
  type SummaryFinding,
  type VerdictResult,
} from "@freecorps/prunae-core";
import type { CheckAnnotationLevel, CheckRunAnnotation, CheckRunConclusion, ReviewEvent, ReviewInlineComment } from "../github/types.ts";
import { redactText, type ReviewDiagnostics } from "./trace.ts";

/** A surviving finding, as the publisher needs it. */
export interface PublishFinding extends GroupableFinding {
  body: string;
  suggestion?: string;
}

export interface PublicationInput {
  /** Findings that survived self-critique (duplicates and repeats included: the plan folds them). */
  findings: readonly PublishFinding[];
  /** Every file of the PR diff (unfiltered), for line mapping. */
  files: readonly DiffFile[];
  filesChanged: number;
  filesReviewed: number;
  filesSkipped: number;
  filesExcluded: number;
  /** Paths of files no part could review. */
  skippedFiles: readonly string[];
  walkthrough?: string;
  diagnostics?: readonly string[];
  /** Default 15. */
  maxInlineComments?: number;
  /** Snap tolerance for `mapCommentLocation` (default 3). */
  snapTolerance?: number;
}

export interface PlannedComment {
  /** The finding the comment is anchored on. */
  primaryId: string;
  /** Every finding the comment represents (primary first). */
  findingIds: string[];
  groupKey: string;
  path: string;
  side: DiffSide;
  line: number;
  startLine?: number;
  body: string;
  mapping: "exact" | "snapped";
}

export interface FindingUpdate {
  findingId: string;
  status: "posted" | "dismissed";
  groupKey: string;
}

export interface Publication {
  verdict: VerdictResult;
  event: ReviewEvent;
  /** Review body with inline comments. */
  body: string;
  comments: PlannedComment[];
  /** Review body when inline comments cannot be posted: every finding listed in the summary. */
  fallbackBody: string;
  checkRun: { conclusion: CheckRunConclusion; title: string; summary: string; annotations: CheckRunAnnotation[] };
  /** Posted findings (group members included) and folded duplicates (`dismissed`). */
  updates: FindingUpdate[];
  duplicates: DuplicateLink[];
  counts: { inline: number; overflow: number; unanchored: number; groups: number; posted: number };
}

interface AnchoredGroup {
  group: FindingGroup<PublishFinding>;
  location: (MappedLocation & { status: "exact" | "snapped" }) | null;
}

const ANNOTATION_LEVEL: Readonly<Record<Severity, CheckAnnotationLevel>> = {
  critical: "failure",
  high: "failure",
  medium: "warning",
  low: "notice",
  info: "notice",
};

/** Maps a group onto the diff: its primary if possible, else its strongest member that maps (which becomes primary). */
function anchor(group: FindingGroup<PublishFinding>, index: DiffLineIndex, tolerance: number | undefined): AnchoredGroup {
  const members = groupMembers(group);
  for (const member of members) {
    const target = member.endLine !== undefined && member.endLine > member.line ? { path: member.path, line: member.line, endLine: member.endLine } : { path: member.path, line: member.line };
    const mapped = mapCommentLocation(index, target, tolerance !== undefined ? { tolerance } : {});
    if (mapped.status === "unmapped") continue;
    const reordered: FindingGroup<PublishFinding> =
      member === group.primary ? group : { key: group.key, primary: member, others: members.filter((m) => m !== member) };
    const location: AnchoredGroup["location"] = { status: mapped.status, path: mapped.path, side: mapped.side, line: mapped.line, hunkIndex: mapped.hunkIndex };
    if (mapped.startLine !== undefined) location.startLine = mapped.startLine;
    return { group: reordered, location };
  }
  return { group, location: null };
}

function summaryFinding(group: FindingGroup<PublishFinding>): SummaryFinding {
  const p = group.primary;
  const out: SummaryFinding = { severity: p.severity, path: p.path, line: p.line, title: redactText(p.title), body: redactText(p.body) };
  if (p.endLine !== undefined && p.endLine > p.line) out.endLine = p.endLine;
  const more = alsoAtLocations(group).length;
  if (more > 0) out.moreLocations = more;
  return out;
}

function commentBody(entry: AnchoredGroup): string {
  const p = entry.group.primary;
  const exact = entry.location?.status === "exact";
  const input = {
    severity: p.severity,
    category: p.category,
    title: redactText(p.title),
    body: redactText(p.body),
    alsoAt: alsoAtLocations(entry.group),
    ...(p.critiqueGrade !== undefined ? { critiqueGrade: p.critiqueGrade } : {}),
    ...(p.suggestion !== undefined ? { suggestion: redactText(p.suggestion) } : {}),
  };
  // A suggestion replaces exactly the commented lines: only commit it where the comment sits on the finding's lines.
  return redactText(formatInlineComment(input, { committableSuggestion: exact }));
}

function annotationFor(group: FindingGroup<PublishFinding>, location: { path: string; startLine: number; endLine: number }): CheckRunAnnotation {
  const p = group.primary;
  const also = alsoAtLocations(group);
  const message = excerpt(redactText(p.body), 600) + (also.length > 0 ? `\nAlso at: ${also.map(formatLocation).join(", ")}` : "");
  return {
    path: location.path,
    startLine: location.startLine,
    endLine: location.endLine,
    annotationLevel: ANNOTATION_LEVEL[p.severity],
    title: excerpt(`[${p.severity}] ${redactText(p.title)}`, 250),
    message,
  };
}

/** Builds the review, its inline comments and the check-run update. */
export function planPublication(input: PublicationInput): Publication {
  const { findings: deduped, duplicates } = dedupeFindings(input.findings);
  const index = buildDiffLineIndex(input.files);
  const anchored = groupFindings(deduped).map((g) => anchor(g, index, input.snapTolerance));
  const { inline, overflow, unanchored } = partitionForPublishing(anchored, {
    isAnchored: (entry) => entry.location !== null,
    maxInlineComments: input.maxInlineComments ?? DEFAULT_MAX_INLINE_COMMENTS,
  });

  const posted = anchored.flatMap((entry) => groupMembers(entry.group));
  const verdict = computeVerdict({ findings: posted, filesSkipped: input.filesSkipped });
  const summaryBase = {
    verdict,
    filesChanged: input.filesChanged,
    filesReviewed: input.filesReviewed,
    filesSkipped: input.filesSkipped,
    filesExcluded: input.filesExcluded,
    skippedFiles: input.skippedFiles,
    ...(input.walkthrough !== undefined ? { walkthrough: redactText(input.walkthrough) } : {}),
    diagnostics: [
      ...(input.diagnostics ?? []).map(redactText),
      ...(duplicates.length > 0 ? [`${duplicates.length} duplicate draft(s) merged into stronger findings`] : []),
    ],
  };
  const body = redactText(
    formatReviewSummary({
      ...summaryBase,
      inlineCount: inline.length,
      overflow: overflow.map((e) => summaryFinding(e.group)),
      unanchored: unanchored.map((e) => summaryFinding(e.group)),
    }),
  );
  const fallbackBody = redactText(
    formatReviewSummary({
      ...summaryBase,
      inlineCount: 0,
      overflow: [...inline, ...overflow].map((e) => summaryFinding(e.group)),
      unanchored: unanchored.map((e) => summaryFinding(e.group)),
    }),
  );

  const comments: PlannedComment[] = inline.map((entry) => {
    const loc = entry.location as NonNullable<AnchoredGroup["location"]>;
    const comment: PlannedComment = {
      primaryId: entry.group.primary.id,
      findingIds: groupMembers(entry.group).map((f) => f.id),
      groupKey: entry.group.key,
      path: loc.path,
      side: loc.side,
      line: loc.line,
      body: commentBody(entry),
      mapping: loc.status,
    };
    if (loc.startLine !== undefined) comment.startLine = loc.startLine;
    return comment;
  });

  const annotations: CheckRunAnnotation[] = [];
  for (const entry of [...inline, ...overflow]) {
    const loc = entry.location as NonNullable<AnchoredGroup["location"]>;
    if (loc.side !== "RIGHT") continue; // annotations address head-side lines only
    annotations.push(annotationFor(entry.group, { path: loc.path, startLine: loc.startLine ?? loc.line, endLine: loc.line }));
  }
  for (const entry of unanchored) {
    const p = entry.group.primary;
    const file = lookupFile(index, p.path);
    if (!file || file.status === "deleted") continue;
    annotations.push(annotationFor(entry.group, { path: file.path, startLine: p.line, endLine: Math.max(p.line, p.endLine ?? p.line) }));
  }

  const updates: FindingUpdate[] = [];
  const keyOf = new Map<string, string>();
  for (const entry of anchored) {
    for (const f of groupMembers(entry.group)) {
      keyOf.set(f.id, entry.group.key);
      updates.push({ findingId: f.id, status: "posted", groupKey: entry.group.key });
    }
  }
  for (const d of duplicates) updates.push({ findingId: d.droppedId, status: "dismissed", groupKey: keyOf.get(d.keptId) ?? `duplicate:${d.keptId}` });

  return {
    verdict,
    event: reviewEventFor(verdict.verdict),
    body,
    comments,
    fallbackBody,
    checkRun: { conclusion: checkConclusionFor(verdict), title: verdictTitle(verdict), summary: body, annotations },
    updates,
    duplicates,
    counts: { inline: inline.length, overflow: overflow.length, unanchored: unanchored.length, groups: anchored.length, posted: posted.length },
  };
}

/** The GitHub payload of planned comments. */
export function toReviewComments(comments: readonly PlannedComment[]): ReviewInlineComment[] {
  return comments.map((c) => {
    const out: ReviewInlineComment = { path: c.path, side: c.side, line: c.line, body: c.body };
    if (c.startLine !== undefined && c.startLine < c.line) {
      out.startLine = c.startLine;
      out.startSide = c.side;
    }
    return out;
  });
}

/**
 * Pairs submitted comments with the ids GitHub assigned. GitHub lists a review's comments in submission order; they
 * are matched per path, in order, so a missing or reordered comment never shifts ids onto another file.
 */
export function matchCommentIds(
  planned: readonly Pick<PlannedComment, "path">[],
  posted: readonly { id: number; path: string; inReplyToId: number | null }[],
): (number | undefined)[] {
  const queues = new Map<string, number[]>();
  for (const c of [...posted].filter((p) => p.inReplyToId === null).sort((a, b) => a.id - b.id)) {
    const queue = queues.get(c.path);
    if (queue) queue.push(c.id);
    else queues.set(c.path, [c.id]);
  }
  return planned.map((c) => queues.get(c.path)?.shift());
}

/** Short operational notes for the summary's collapsed diagnostics. */
export function diagnosticNotes(
  diagnostics: ReviewDiagnostics | null,
  extra: { critiqueNotices?: readonly string[]; duplicates?: number; critique?: { graded: number; dismissed: number; filtered: number } } = {},
): string[] {
  const notes: string[] = [];
  if (diagnostics) {
    const p = diagnostics.parts;
    notes.push(
      `parts: ${p.total} reviewed in parallel` +
        (p.degraded > 0 ? `, ${p.degraded} degraded to a fast pass` : "") +
        (p.failed > 0 ? `, ${p.failed} failed` : "") +
        (diagnostics.lookups.calls > 0 ? `; ${diagnostics.lookups.calls} code lookup(s)` : ""),
    );
    for (const left of diagnostics.stageLeftOut) notes.push(`${left.stage.replace("_", " ")} left out: ${excerpt(left.reason, 160)}`);
  }
  if (extra.critique) {
    notes.push(`self-critique: ${extra.critique.graded} draft(s) graded, ${extra.critique.dismissed} dismissed, ${extra.critique.filtered} below the confidence bar`);
  }
  for (const n of extra.critiqueNotices ?? []) notes.push(n);
  if (extra.duplicates !== undefined && extra.duplicates > 0) notes.push(`${extra.duplicates} duplicate draft(s) merged`);
  return notes;
}
