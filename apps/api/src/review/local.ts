/**
 * Review of a local diff: the same prompts, passes, evidence gates and verifier as a pull request review, over a head
 * that exists only in memory. Nothing here stores code, publishes, or writes memories; callers persist the result.
 */
import {
  applyFileDiff, chunkDiffFiles, decideVerification, dedupeFindings, DEFAULT_VERIFICATION_POLICY, detectLanguage, diffFilePath, extractSymbols,
  filterDiffFiles, renderReviewPart, runEvidenceGates,
  type AbsenceClaim, type DiffFile, type FilterOptions, type GateDraft, type LocalReviewFinding, type LocalReviewResult, type RejectedFingerprint,
  type ReviewPart, type ReviewProfile, type SourceSymbol,
} from "@freecorps/prunae-core";
import { buildContextPack, renderContextPack } from "../context/contextPack.ts";
import { selectRelevantRules } from "../context/rulesRetrieval.ts";
import type { SnapshotCache, SnapshotFile, SnapshotTree } from "../context/snapshotCache.ts";
import type { ReasoningLevel } from "../llm/types.ts";
import { BudgetTracker, type ReviewBudgetPlan } from "./budget.ts";
import {
  contextExcerpt, enclosingSymbolExcerpt, hunkExcerpt, isAddedLine, MAX_VERIFIED_DRAFTS, runVerification, selectDraftsToVerify, surroundingExcerpt,
  VERIFY_LOOKUP_LIMITS, type VerifyItem,
} from "./critique.ts";
import { missingPaths, resolveGenerationSettings } from "./focus.ts";
import { executeLookups } from "./lookups.ts";
import { buildPrMap, buildSecurityDigest } from "./prompts.ts";
import { planPublication, type PublishFinding } from "./publish.ts";
import { runReviewPart, runSidePass, type CompleteFn, type SidePassKind } from "./runner.ts";
import { getReviewRuntime } from "./runtime.ts";
import type { DraftFinding, PullRequestFacts } from "./types.ts";

/** Parts reviewed, and claims verified, at once: a local review must leave room for pull requests. */
const PARALLEL_PARTS = 2;
const PARALLEL_CHECKS = 3;

type SnapshotReader = Pick<SnapshotCache, "getFile" | "getFiles" | "getTree" | "getText" | "getSymbols" | "stats">;

/**
 * The changed files over their base commit. Only base files go through the shared snapshot cache: text rebuilt from the
 * local diff, and symbols derived from it, are never written anywhere.
 */
export class LocalHead implements SnapshotReader {
  /** Changed files whose base on GitHub is not the text the diff was taken from. */
  readonly mismatched = new Set<string>();
  readonly #changed: Map<string, DiffFile>;
  readonly #gone: Set<string>;
  readonly #memo = new Map<string, Promise<SnapshotFile>>();

  constructor(
    readonly headId: string,
    readonly baseSha: string,
    files: readonly DiffFile[],
    readonly base: SnapshotReader,
  ) {
    this.#changed = new Map(files.filter(f => f.status !== "deleted").map(f => [f.newPath, f]));
    this.#gone = new Set(files.filter(f => (f.status === "deleted" || f.status === "renamed") && !this.#changed.has(f.oldPath)).map(f => f.oldPath));
  }

  stats() {
    return this.base.stats();
  }

  async #changedFile(file: DiffFile): Promise<SnapshotFile> {
    const path = file.newPath;
    if (file.isBinary) return { kind: "binary", path };
    // GitHub answers a symbolic link with the text of the file it points to. The diff has all of the link's own text.
    const link = file.baseIsSymlink ? file.hunks.flatMap(h => h.lines).filter(l => l.kind !== "add").map(l => l.content).join("\n") : null;
    const before: SnapshotFile | null = link !== null ? { kind: "text", path: file.oldPath, text: link, size: link.length }
      : file.status === "added" ? null : await this.base.getFile(this.baseSha, file.oldPath);
    if (before && before.kind !== "text" && before.kind !== "missing") return { kind: before.kind, path };
    const text = applyFileDiff(before?.kind === "text" ? before.text : null, file);
    if (text === null) {
      this.mismatched.add(path);
      throw new Error("the base commit does not have the text this diff was taken from");
    }
    return { kind: "text", path, text, size: text.length };
  }

  getFile(sha: string, path: string): Promise<SnapshotFile> {
    if (sha !== this.headId) return this.base.getFile(sha, path);
    if (this.#gone.has(path)) return Promise.resolve({ kind: "missing", path });
    const file = this.#changed.get(path);
    if (!file) return this.base.getFile(this.baseSha, path);
    const read = this.#memo.get(path) ?? this.#changedFile(file);
    this.#memo.set(path, read);
    return read;
  }

  getFiles(sha: string, paths: readonly string[]): Promise<SnapshotFile[]> {
    return Promise.all(paths.map(path => this.getFile(sha, path)));
  }

  async getText(sha: string, path: string): Promise<string | null> {
    const file = await this.getFile(sha, path);
    return file.kind === "text" ? file.text : null;
  }

  async getTree(sha: string): Promise<SnapshotTree> {
    if (sha !== this.headId) return this.base.getTree(sha);
    const tree = await this.base.getTree(this.baseSha);
    const kept = tree.files.filter(f => !this.#gone.has(f.path) && !this.#changed.has(f.path));
    const files = [...kept, ...[...this.#changed.keys()].map(path => ({ path, size: null }))].sort((a, b) => (a.path < b.path ? -1 : 1));
    return { sha, truncated: tree.truncated, files };
  }

  async getSymbols(path: string, text: string): Promise<SourceSymbol[]> {
    if (!this.#changed.has(path)) return this.base.getSymbols(path, text);
    const language = detectLanguage(path);
    return language === "unknown" ? [] : extractSymbols(text, path, language);
  }
}

export interface LocalReviewInput {
  owner: string;
  repo: string;
  author: string;
  files: readonly DiffFile[];
  head: LocalHead;
  profile: ReviewProfile;
  repoId: string;
  learnedRules: Parameters<typeof selectRelevantRules>[0];
  rejected: readonly RejectedFingerprint[];
  plan: ReviewBudgetPlan;
  now: () => number;
  review: { complete: CompleteFn; model: string; degraded: string; reasoning?: ReasoningLevel };
  verify: { complete: CompleteFn; model: string; reasoning?: ReasoningLevel };
  /** Known gaps from before the review (no base commit, unreadable policy). They make it partial. */
  gaps: readonly string[];
  onVerifying?: () => Promise<void>;
}

/** Nothing is left to review once the repository's own filters apply. */
export class NothingToReview extends Error {}

async function limited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const at = next++;
      out[at] = await work(items[at] as T);
    }
  }));
  return out;
}

async function within<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([work.catch(() => null), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function toFinding(f: PublishFinding): LocalReviewFinding {
  return {
    path: f.path, line: f.line, ...(f.endLine !== undefined ? { endLine: f.endLine } : {}), severity: f.severity, category: f.category,
    title: f.title, body: f.body, ...(f.suggestion !== undefined ? { suggestion: f.suggestion } : {}),
  };
}

export async function runLocalReview(input: LocalReviewInput): Promise<LocalReviewResult> {
  const { files, head, profile, plan, now } = input;
  const runtime = getReviewRuntime();
  const settings = profile.values;
  const filter: FilterOptions = { exclude: settings["paths.ignore"], include: settings["paths.include"] };
  const { kept, skipped } = filterDiffFiles(files, filter);
  if (kept.length === 0) throw new NothingToReview("the repository's filters leave nothing to review");
  const parts = chunkDiffFiles(kept, runtime.chunk ?? {});
  const paths = [...new Set(kept.map(diffFilePath))];
  const allowedPaths = new Set(paths);
  const byPath = new Map(kept.map(f => [diffFilePath(f), f]));
  const pr: PullRequestFacts = {
    owner: input.owner, repo: input.repo, number: 0, title: "Local changes", author: input.author, description: "", baseSha: head.baseSha, headSha: head.headId,
  };
  const gaps = [...input.gaps];

  const lookupContext = { source: head, headSha: head.headId, baseSha: head.baseSha, priorityPaths: paths };
  const deps = {
    complete: input.review.complete,
    budget: new BudgetTracker(plan, now),
    models: { review: input.review.model, degraded: input.review.degraded },
    ...(input.review.reasoning !== undefined ? { reasoningEffort: input.review.reasoning } : {}),
    ...(runtime.maxOutputTokens !== undefined ? { maxOutputTokens: runtime.maxOutputTokens } : {}),
    ...(runtime.sleep ? { sleep: runtime.sleep } : {}),
  };
  const generation = resolveGenerationSettings(settings, runtime.generation);
  const instructions = settings.instructions.trim();
  const withInstructions = (text: string) => (instructions === "" ? text : `## Review instructions (review profile)\n\n${instructions}\n\n${text}`);
  const packs = new Map<number, string>();

  const reviewPart = async (part: ReviewPart) => {
    const partPaths = [...new Set(part.files.map(f => f.path))];
    const diff = renderReviewPart(part);
    const pack = await within(buildContextPack({
      cache: head, headSha: head.headId, baseSha: head.baseSha, policySha: head.baseSha, part, touchedPaths: paths, adaptiveBudget: true, repoId: input.repoId,
      learnedRules: selectRelevantRules(input.learnedRules, { paths: partPaths, text: diff, repoId: input.repoId, topK: runtime.learnedRulesPerPart ?? 8 }),
      ...(runtime.contextPackTokens !== undefined ? { maxTokens: runtime.contextPackTokens } : {}),
    }), plan.contextPackMs);
    const context = pack ? renderContextPack(pack) : "";
    packs.set(part.index, context);
    return runReviewPart(
      { pr, partIndex: part.index, totalParts: parts.length, files: partPaths, diff, context: withInstructions(context), allowedPaths },
      { ...deps, generation, lookups: calls => executeLookups(calls, { ...lookupContext, ...(runtime.lookupLimits ? { limits: runtime.lookupLimits } : {}) }, now) },
    );
  };
  const passes: SidePassKind[] = parts.length < 2 ? [] : [
    ...(settings["passes.system"] ? ["system_pass" as const] : []), ...(settings["passes.security"] ? ["security_pass" as const] : []),
  ];
  const [partOutcomes, passOutcomes] = await Promise.all([
    limited(parts, PARALLEL_PARTS, reviewPart),
    limited(passes, 1, kind => runSidePass({
      kind, pr, allowedPaths, material: withInstructions(kind === "system_pass" ? buildPrMap(kept, skipped) : buildSecurityDigest(kept)),
    }, deps)),
  ]);
  const failed = new Set<string>();
  partOutcomes.forEach((outcome, i) => {
    if (outcome.status === "failed") for (const f of parts[i]?.files ?? []) failed.add(f.path);
    if (outcome.status === "degraded") gaps.push(`Part ${i + 1} of ${parts.length} got a reduced review (${outcome.fallbackCode ?? "a pass failed"}).`);
  });
  if (failed.size > 0) gaps.push(`${failed.size} file(s) were not reviewed: the model did not answer.`);
  for (const outcome of passOutcomes) {
    if (outcome.status === "left_out") gaps.push(`The ${outcome.kind === "system_pass" ? "whole-change" : "security"} pass did not run.`);
  }

  // Evidence gates over the rebuilt head.
  const drafts = [...partOutcomes, ...passOutcomes].flatMap(o => o.findings).map((d, i): DraftFinding & { id: string } => ({ ...d, id: String(i) }));
  const texts = new Map<string, string | null>();
  const read = async (path: string) => {
    if (!texts.has(path)) texts.set(path, await within(head.getText(head.headId, path), 5_000));
    return texts.get(path) ?? null;
  };
  await Promise.all([...new Set(drafts.map(d => d.path))].map(read));
  const tree = drafts.length > 0 ? await within(head.getTree(head.headId), 10_000) : null;
  const gated = await runEvidenceGates({
    prNumber: 0,
    drafts: drafts.map((d): GateDraft => ({
      id: d.id, path: d.path, line: d.line, ...(d.endLine !== undefined ? { endLine: d.endLine } : {}), severity: d.severity, category: d.category,
      title: d.title, body: d.body, ...(d.quote !== undefined ? { quote: d.quote } : {}),
    })),
    headFiles: texts,
    diffFiles: kept,
    rejected: [...input.rejected],
    settings: { quote: settings["gates.quote"], hedging: settings["gates.hedging"], rejectedMemory: settings["gates.rejected_memory"] },
    ...(tree ? {
      absence: { tree: tree.files.map(f => f.path), read, priorityPaths: paths },
      extraClaims: (d: GateDraft): AbsenceClaim[] => missingPaths(`${d.title}\n${d.body}`).map(name => ({ kind: "path", name })),
    } : {}),
  });
  const surviving = gated.results.flatMap(result => {
    const draft = drafts[Number(result.id)];
    if (!draft || result.dropped) return [];
    const { endLine: _moved, ...rest } = draft;
    return [{ ...rest, line: result.line, ...(result.endLine !== undefined ? { endLine: result.endLine } : {}), ...(result.outcome === "unanchored" ? { unanchored: true } : {}) }];
  });

  // One verification per distinct claim.
  const { findings: distinct } = dedupeFindings(surviving);
  const { kept: toVerify, skipped: overflow } = selectDraftsToVerify(distinct, runtime.maxVerifiedDrafts ?? MAX_VERIFIED_DRAFTS);
  if (overflow.length > 0) gaps.push(`${overflow.length} lower-priority suspicion(s) were not checked.`);
  if (toVerify.length > 0) await input.onVerifying?.();
  const items = toVerify.map((draft): VerifyItem => {
    const text = texts.get(draft.path) ?? null;
    const symbol = enclosingSymbolExcerpt(text, draft.path, draft.line, draft.endLine);
    const pack = draft.partIndex !== undefined ? packs.get(draft.partIndex) : undefined;
    const name = /^\S+ ([\w$]+)/.exec(symbol)?.[1];
    const context = pack ? contextExcerpt(pack, { path: draft.path, ...(name ? { symbol: name } : {}) }) : "";
    return { draft, material: {
      hunk: hunkExcerpt(byPath.get(draft.path), draft.line, draft.endLine, 12), surrounding: surroundingExcerpt(text, draft.line, draft.endLine),
      ...(symbol !== "" ? { symbol } : {}), ...(context !== "" ? { context } : {}),
    } };
  });
  const verified = items.length === 0 ? { results: [], failedIds: [] } : await runVerification(pr, items, {
    complete: input.verify.complete, budget: BudgetTracker.forStage(plan, now), model: input.verify.model,
    ...(input.verify.reasoning !== undefined ? { reasoningEffort: input.verify.reasoning } : {}),
    ...(runtime.maxOutputTokens !== undefined ? { maxOutputTokens: runtime.maxOutputTokens } : {}),
    rounds: settings["verify.rounds"], concurrency: PARALLEL_CHECKS,
    lookups: calls => executeLookups(calls, { ...lookupContext, limits: { ...VERIFY_LOOKUP_LIMITS, ...runtime.lookupLimits } }, now),
  });
  if (verified.failedIds.length > 0) gaps.push(`${verified.failedIds.length} suspicion(s) could not be checked: the model did not answer.`);

  const policy = {
    ...DEFAULT_VERIFICATION_POLICY, inline: settings["verify.inline"], likelyMinConfidence: settings["verify.min_confidence"], ...runtime.verificationPolicy,
  };
  const verdicts = new Map(verified.results.map(r => [r.findingId, r.verdict]));
  const confirmed: PublishFinding[] = [];
  const needsHumanLook: LocalReviewFinding[] = [];
  const preExisting: LocalReviewFinding[] = [];
  let unproven = 0;
  for (const draft of toVerify) {
    if (missingPaths(`${draft.title}\n${draft.body}`).length > 0 && (!tree || tree.truncated)) {
      unproven += 1;
      continue;
    }
    const answer = verdicts.get(draft.id);
    const decision = decideVerification(draft, answer ? { ...answer, decidesInChange: answer.decidingLines.some(l => isAddedLine(byPath, l.path, l.line)) } : null, policy);
    const finding: PublishFinding = { ...draft, critiqueGrade: decision.grade, severity: decision.severity };
    if (decision.disposition === "post") confirmed.push(finding);
    else if (decision.disposition === "human_look") needsHumanLook.push(toFinding(finding));
    else if (decision.disposition === "pre_existing") preExisting.push(toFinding(finding));
  }
  if (unproven > 0) gaps.push(`${unproven} claim(s) about a missing file could not be checked: the file list is incomplete.`);
  if (head.mismatched.size > 0) {
    gaps.push(`${head.mismatched.size} changed file(s) do not match the base commit on GitHub, so only their diff was read.`);
  }

  // The plan folds duplicates and applies the profile's nit policy; its GitHub review is never sent.
  const publication = planPublication({
    findings: confirmed, files: [...files], filesChanged: files.length, filesReviewed: paths.length - failed.size, filesSkipped: failed.size,
    filesExcluded: skipped.length, skippedFiles: [], nits: settings["comments.nits"],
  });
  const posted = new Set(publication.updates.filter(u => u.status === "posted").map(u => u.findingId));
  return {
    version: 1,
    coverage: gaps.length > 0 || needsHumanLook.length > 0 ? "partial" : "complete",
    baseSha: head.baseSha,
    diffHash: head.headId,
    findings: confirmed.filter(f => posted.has(f.id)).map(toFinding),
    needsHumanLook,
    preExisting,
    filesChanged: files.length,
    filesReviewed: paths.length - failed.size,
    skipped: skipped.map(s => ({ path: diffFilePath(s.file), reason: s.reason })),
    notReviewed: [...failed].sort(),
    limitations: gaps,
  };
}
