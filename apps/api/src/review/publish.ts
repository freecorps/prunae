/**
 * Publication plan: turns the findings that survived verification into one GitHub review and one check-run update.
 *
 * ```text
 * survivors ─► splitRepeats (already posted, still open in an earlier round of the PR → not re-posted, carried forward,
 *              at the higher of the two severities)
 *           ─► dedupeFindings (overlapping drafts of parts, whole-PR pass, security pass → strongest one)
 *           ─► groupFindings (one root cause → one primary comment + "Also at")
 *           ─► mapCommentLocation per group (exact / snapped → inline; unmapped, or outside the PR's own diff → summary)
 *           ─► nits (`off`: low/info groups dropped) ─► partitionForPublishing (≤ maxInlineComments inline, at or
 *              above the severity floor, nits only with `nits: inline`; the rest listed in the summary)
 *           ─► computeVerdict over every posted finding (+ filesSkipped, + still-open findings of earlier rounds)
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
  formatGateSummary,
  formatInlineComment,
  formatLocation,
  formatReviewSummary,
  groupFindings,
  groupMembers,
  isDuplicateFinding,
  lookupFile,
  mapCommentLocation,
  normalizeCategory,
  normalizeFindingPathKey,
  normalizeTitle,
  partitionForPublishing,
  reviewEventFor,
  severityRank,
  verdictTitle,
  DEFAULT_MAX_INLINE_COMMENTS,
  type DiffFile,
  type DiffLineIndex,
  type DiffSide,
  type DuplicateLink,
  type FindingGroup,
  type GroupableFinding,
  type MappedLocation,
  type NitMode,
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

/** A finding an earlier review of the same PR posted and nobody resolved or dismissed since. */
export interface PriorOpenFinding extends GroupableFinding {
  body: string;
  /** Posted as an inline comment: its GitHub thread can be resolved, and resolving it closes the finding. */
  threaded?: boolean;
}

/**
 * Whether an earlier round's open finding is carried into this round's summary and verdict. A summary-only note
 * (no thread) below `high` is shown once: nobody can resolve it on GitHub, and only a rewrite of its exact line
 * would clear it, so carrying it would keep the check red for good. When a later round finds the same defect again,
 * it is posted again as a fresh finding.
 */
export function carriesForward(p: PriorOpenFinding): boolean {
  return p.threaded === true || p.severity === "critical" || p.severity === "high";
}

export interface PublicationInput {
  incomplete?: boolean;
  /** Findings that survived verification (duplicates and repeats included: the plan folds them). */
  findings: readonly PublishFinding[];
  /** Every file of the reviewed diff (unfiltered), for line mapping. */
  files: readonly DiffFile[];
  /**
   * The pull request's own diff, when `files` is only what a follow-up round reviewed. GitHub rejects a whole review
   * over one comment outside it, e.g. on a line the last commits put back as it is in the base.
   */
  pullFiles?: readonly DiffFile[];
  filesChanged: number;
  filesReviewed: number;
  filesSkipped: number;
  filesExcluded: number;
  /** Paths of files no part could review. */
  skippedFiles: readonly string[];
  walkthrough?: string;
  /** Deterministic blast-radius section (`renderBlastRadiusWalkthrough`). */
  blastRadius?: string;
  /** Set on a follow-up round that reviewed only the commits pushed since `fromSha`. */
  incremental?: { fromSha: string; toSha: string };
  /** Findings still open from earlier rounds: never re-posted, listed in the summary and counted in the verdict. */
  priorOpen?: readonly PriorOpenFinding[];
  /**
   * Serious drafts the verifier could not confirm or refute. Listed under "Needs a human look" (never inline, never counted as
   * posted findings); their presence makes the review incomplete, so it can never approve.
   */
  needsHumanLook?: readonly SummaryFinding[];
  /** Defects the verifier confirmed in code this PR did not introduce: listed, never inline, not in the verdict. */
  preExisting?: readonly SummaryFinding[];
  diagnostics?: readonly string[];
  /** Default 15. */
  maxInlineComments?: number;
  /** Groups below this severity are listed in the summary instead of inline. Default: none. */
  minInlineSeverity?: Severity;
  /** `low` / `info` groups: `off` drops them, `summary` lists them, `inline` treats them like the rest (default). */
  nits?: NitMode;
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
  /** A complete review that leaves only `low` / `info` findings open: Prunae's earlier request for changes no longer stands. */
  withdrawRequest: boolean;
  /** Review body with inline comments. */
  body: string;
  comments: PlannedComment[];
  /** Review body when inline comments cannot be posted: every finding listed in the summary. */
  fallbackBody: string;
  checkRun: { conclusion: CheckRunConclusion; title: string; summary: string; annotations: CheckRunAnnotation[] };
  /** Posted findings (group members included) and folded duplicates (`dismissed`). */
  updates: FindingUpdate[];
  duplicates: DuplicateLink[];
  /** Drafts not re-posted because an earlier round already posted them (`dismissed`, carried forward instead). */
  repeats: { droppedId: string; priorId: string }[];
  /** Earlier findings a repeat rated higher. They keep that severity from now on. */
  raised: { priorId: string; severity: Severity }[];
  /** Earlier findings whose file the pull request no longer has. */
  deletedPriorIds: string[];
  counts: { inline: number; overflow: number; unanchored: number; groups: number; posted: number; repeats: number; carried: number; nitsDropped: number };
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

/** The part of a location in the reviewed diff that the pull request's own diff has too. Both share the head side only. */
function withinPull(location: NonNullable<AnchoredGroup["location"]>, pull: DiffLineIndex): AnchoredGroup["location"] {
  if (location.side !== "RIGHT") return null;
  const mapped = mapCommentLocation(pull, { path: location.path, side: "RIGHT", line: location.startLine ?? location.line, endLine: location.line }, { tolerance: 0 });
  if (mapped.status === "unmapped") return null;
  const { path, side, line, startLine, hunkIndex } = mapped;
  return { status: mapped.status === "exact" ? location.status : "snapped", path, side, line, hunkIndex, ...(startLine !== undefined ? { startLine } : {}) };
}

/** Maps a group onto the diff: its primary if possible, else its strongest member that maps (which becomes primary). */
function anchor(group: FindingGroup<PublishFinding>, index: DiffLineIndex, tolerance: number | undefined, pull?: DiffLineIndex): AnchoredGroup {
  const members = groupMembers(group);
  for (const member of members) {
    const target = member.endLine !== undefined && member.endLine > member.line ? { path: member.path, line: member.line, endLine: member.endLine } : { path: member.path, line: member.line };
    const mapped = mapCommentLocation(index, target, tolerance !== undefined ? { tolerance } : {});
    if (mapped.status === "unmapped") continue;
    const reordered: FindingGroup<PublishFinding> =
      member === group.primary ? group : { key: group.key, primary: member, others: members.filter((m) => m !== member) };
    const reviewed: NonNullable<AnchoredGroup["location"]> = { status: mapped.status, path: mapped.path, side: mapped.side, line: mapped.line, hunkIndex: mapped.hunkIndex };
    if (mapped.startLine !== undefined) reviewed.startLine = mapped.startLine;
    const location = pull ? withinPull(reviewed, pull) : reviewed;
    if (!location) continue;
    return { group: reordered, location };
  }
  return { group, location: null };
}

function summaryFinding(group: FindingGroup<PublishFinding | PriorOpenFinding>): SummaryFinding {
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

/**
 * Whether a new draft repeats a finding an earlier round already posted: the same defect at (nearly) the same place,
 * or the same title and category on the same file (its lines moved with later commits).
 */
export function isRepeatOfPrior(draft: GroupableFinding, prior: GroupableFinding): boolean {
  if (normalizeFindingPathKey(draft.path) !== normalizeFindingPathKey(prior.path)) return false;
  if (isDuplicateFinding(draft, prior, { compareText: true })) return true;
  // Title-only matching would merge two leaked secrets of one file: those are matched by location only.
  if (draft.groupKey?.startsWith("secret:") || prior.groupKey?.startsWith("secret:")) return false;
  const title = normalizeTitle(draft.title);
  return title !== "" && title === normalizeTitle(prior.title) && normalizeCategory(draft.category) === normalizeCategory(prior.category);
}

/** Separates drafts that repeat a still-open finding of an earlier round from the fresh ones. */
export function splitRepeats<T extends GroupableFinding>(
  drafts: readonly T[],
  priorOpen: readonly GroupableFinding[],
): { fresh: T[]; repeats: { droppedId: string; priorId: string }[] } {
  const fresh: T[] = [];
  const repeats: { droppedId: string; priorId: string }[] = [];
  for (const d of drafts) {
    const prior = priorOpen.find((p) => isRepeatOfPrior(d, p));
    if (prior) repeats.push({ droppedId: d.id, priorId: prior.id });
    else fresh.push(d);
  }
  return { fresh, repeats };
}

/** The earlier findings that a repeat rates higher, with the highest severity given. A lower one never softens them. */
function raisedSeverities(drafts: readonly GroupableFinding[], prior: readonly GroupableFinding[], repeats: Publication["repeats"]): Publication["raised"] {
  return prior.flatMap((p) => {
    const ids = new Set(repeats.filter((r) => r.priorId === p.id).map((r) => r.droppedId));
    const severity = drafts.filter((d) => ids.has(d.id)).reduce((top, d) => (severityRank(d.severity) > severityRank(top) ? d.severity : top), p.severity);
    return severity === p.severity ? [] : [{ priorId: p.id, severity }];
  });
}

/** Files the diffs delete. A rename is no deletion, and neither is a path that another entry still has. */
function deletedPaths(files: readonly DiffFile[]): Set<string> {
  const kept = new Set(files.filter((f) => f.status !== "deleted").map((f) => normalizeFindingPathKey(f.newPath)));
  return new Set(files.filter((f) => f.status === "deleted").map((f) => normalizeFindingPathKey(f.oldPath)).filter((path) => !kept.has(path)));
}

/** Builds the review, its inline comments and the check-run update. */
export function planPublication(input: PublicationInput): Publication {
  const deleted = deletedPaths([...input.files, ...(input.pullFiles ?? [])]);
  const onDeleted = (p: PriorOpenFinding) => deleted.has(normalizeFindingPathKey(p.path));
  const priorOpen = (input.priorOpen ?? []).filter((p) => !onDeleted(p));
  const deletedPriorIds = (input.priorOpen ?? []).filter(onDeleted).map((p) => p.id);
  // Repeats are matched only against findings that carry forward: a draft repeating a summary-only note is posted
  // again as fresh (the defect is still there), instead of vanishing with the note.
  const { fresh, repeats } = splitRepeats(input.findings, priorOpen.filter(carriesForward));
  const raised = raisedSeverities(input.findings, priorOpen, repeats);
  const severityOf = new Map(raised.map((r) => [r.priorId, r.severity]));
  // One summary entry per root cause.
  const carried = groupFindings(priorOpen.filter(carriesForward).map((p) => ({ ...p, severity: severityOf.get(p.id) ?? p.severity })));
  const { findings: deduped, duplicates } = dedupeFindings(fresh, { compareText: true });
  const index = buildDiffLineIndex(input.files);
  const pullIndex = input.pullFiles ? buildDiffLineIndex(input.pullFiles) : undefined;
  const isNit = (entry: AnchoredGroup) => entry.group.primary.severity === "low" || entry.group.primary.severity === "info";
  const grouped = groupFindings(deduped).map((g) => anchor(g, index, input.snapTolerance, pullIndex));
  const nitsDropped = input.nits === "off" ? grouped.filter(isNit) : [];
  const anchored = nitsDropped.length > 0 ? grouped.filter((entry) => !isNit(entry)) : grouped;
  const floor = input.minInlineSeverity;
  const { inline, overflow, unanchored } = partitionForPublishing(anchored, {
    isAnchored: (entry) => entry.location !== null,
    maxInlineComments: input.maxInlineComments ?? DEFAULT_MAX_INLINE_COMMENTS,
    inlineEligible: (entry) =>
      (floor === undefined || severityRank(entry.group.primary.severity) >= severityRank(floor)) && !(input.nits === "summary" && isNit(entry)),
  });

  const posted = anchored.flatMap((entry) => groupMembers(entry.group));
  const redacted = (f: SummaryFinding): SummaryFinding => ({ ...f, title: redactText(f.title), ...(f.body !== undefined ? { body: redactText(f.body) } : {}) });
  const needsHumanLook = (input.needsHumanLook ?? []).map(redacted);
  const preExisting = (input.preExisting ?? []).map(redacted);
  const verdict = computeVerdict({
    incomplete: input.incomplete === true || needsHumanLook.length > 0,
    findings: posted,
    filesSkipped: input.filesSkipped,
    ...(carried.length > 0 ? { carriedForward: carried.map((g) => g.primary) } : {}),
  });
  const withdrawRequest = verdict.verdict === "comment" &&
    [...posted, ...carried.flatMap((g) => groupMembers(g))].every((f) => f.severity === "low" || f.severity === "info");
  const summaryBase = {
    verdict,
    filesChanged: input.filesChanged,
    filesReviewed: input.filesReviewed,
    filesSkipped: input.filesSkipped,
    filesExcluded: input.filesExcluded,
    skippedFiles: input.skippedFiles,
    ...(input.walkthrough !== undefined ? { walkthrough: redactText(input.walkthrough) } : {}),
    ...(input.blastRadius !== undefined && input.blastRadius !== "" ? { blastRadius: input.blastRadius } : {}),
    ...(input.incremental !== undefined ? { incremental: input.incremental } : {}),
    ...(carried.length > 0 ? { carriedForward: carried.map((g) => summaryFinding(g)) } : {}),
    ...(needsHumanLook.length > 0 ? { needsHumanLook } : {}),
    ...(preExisting.length > 0 ? { preExisting } : {}),
    diagnostics: [
      ...(input.diagnostics ?? []).map(redactText),
      ...(duplicates.length > 0 ? [`${duplicates.length} duplicate draft(s) merged into stronger findings`] : []),
      ...(repeats.length > 0 ? [`${repeats.length} finding(s) already posted in an earlier round not re-posted (still open, carried forward)`] : []),
      ...(deletedPriorIds.length > 0 ? [`${deletedPriorIds.length} earlier finding(s) closed: their file was deleted`] : []),
      ...(nitsDropped.length > 0 ? [`${nitsDropped.length} low/info finding(s) not posted (nits: off)`] : []),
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
  for (const r of repeats) updates.push({ findingId: r.droppedId, status: "dismissed", groupKey: `repeat:${r.priorId}` });
  for (const entry of nitsDropped) {
    for (const f of groupMembers(entry.group)) updates.push({ findingId: f.id, status: "dismissed", groupKey: `nit:${entry.group.key}` });
  }

  // An incomplete review (withheld or ungraded drafts, unread files) never approves, whatever the verdict math says.
  const event = reviewEventFor(verdict.verdict);
  return {
    verdict,
    event: event === "APPROVE" && (input.incomplete === true || needsHumanLook.length > 0) ? "COMMENT" : event,
    body,
    comments,
    fallbackBody,
    checkRun: { conclusion: checkConclusionFor(verdict), title: verdictTitle(verdict), summary: body, annotations },
    updates,
    duplicates,
    repeats,
    raised,
    deletedPriorIds,
    withdrawRequest,
    counts: {
      inline: inline.length,
      overflow: overflow.length,
      unanchored: unanchored.length,
      groups: anchored.length,
      posted: posted.length,
      repeats: repeats.length,
      carried: carried.length,
      nitsDropped: nitsDropped.length,
    },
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

/** `3 length, 2 no tool call` (largest first). */
export function formatCounts(counts: Readonly<Record<string, number>>): string {
  return Object.entries(counts)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([code, n]) => `${n} ${code.replace(/_/g, " ")}`)
    .join(", ");
}

/** Short operational notes for the summary's collapsed diagnostics. */
export function diagnosticNotes(
  diagnostics: ReviewDiagnostics | null,
  extra: { critiqueNotices?: readonly string[]; duplicates?: number; critique?: { graded: number; dismissed: number; filtered: number; confirmed?: number } } = {},
): string[] {
  const notes: string[] = [];
  if (diagnostics) {
    const p = diagnostics.parts;
    const f = diagnostics.fallbacks;
    const why = (counts: Readonly<Record<string, number>> | undefined) =>
      counts && Object.keys(counts).length > 0 ? ` (${formatCounts(counts)})` : "";
    notes.push(
      `parts: ${p.total} reviewed in parallel` +
        (p.degraded > 0 ? `, ${p.degraded} degraded${why(f?.partsDegraded)}` : "") +
        (p.failed > 0 ? `, ${p.failed} failed${why(f?.partsFailed)}` : "") +
        (diagnostics.lookups.calls > 0 ? `; ${diagnostics.lookups.calls} code lookup(s)` : ""),
    );
    for (const pass of f?.sidePassesDegraded ?? []) {
      notes.push(`${pass.stage.replace(/_/g, " ")} degraded (${pass.code.replace(/_/g, " ")})`);
    }
    for (const left of diagnostics.stageLeftOut) notes.push(`${left.stage.replace("_", " ")} left out: ${excerpt(left.reason, 160)}`);
    if (f?.recovered && Object.keys(f.recovered).length > 0) notes.push(`structured output recovered: ${formatCounts(f.recovered)}`);
    if (diagnostics.incremental) {
      notes.push(`incremental review: ${diagnostics.incremental.fromSha.slice(0, 7)}...${diagnostics.incremental.toSha.slice(0, 7)}`);
    }
    if (diagnostics.incrementalFallback) {
      const why =
        diagnostics.incrementalFallback === "force_push"
          ? "the last reviewed commit is no longer an ancestor of the head (force-push or rebase)"
          : diagnostics.incrementalFallback === "compare_unavailable"
            ? "the commit comparison is not available"
            : diagnostics.incrementalFallback === "prior_incomplete"
              ? `the previous round was incomplete${diagnostics.incrementalFallbackDetail ? ` (${diagnostics.incrementalFallbackDetail})` : ""}`
              : diagnostics.incrementalFallback === "base_changed"
                ? "the pull request's base no longer continues the one last reviewed"
                : diagnostics.incrementalFallback === "compare_limit"
                  ? "the commit comparison reached GitHub's 300-file limit"
                  : "the commit comparison failed";
      notes.push(`full PR diff reviewed: ${why}`);
    }
    if (diagnostics.secretsDetected !== undefined && diagnostics.secretsDetected > 0) {
      notes.push(`secret scanner: ${diagnostics.secretsDetected} leaked credential(s) detected before any model call`);
    }
    if (diagnostics.gates && diagnostics.gates.checked > 0) notes.push(formatGateSummary(diagnostics.gates));
    for (const n of diagnostics.gates?.notices ?? []) notes.push(n);
  }
  if (extra.critique) {
    const c = extra.critique;
    notes.push(
      `verifier: ${c.graded} draft(s) checked` +
        (c.confirmed !== undefined ? `, ${c.confirmed} confirmed` : "") +
        `, ${c.dismissed} refuted or dropped` +
        (c.filtered > 0 ? `, ${c.filtered} not confirmed` : ""),
    );
  }
  for (const n of extra.critiqueNotices ?? []) notes.push(n);
  if (extra.duplicates !== undefined && extra.duplicates > 0) notes.push(`${extra.duplicates} duplicate draft(s) merged`);
  return notes;
}
