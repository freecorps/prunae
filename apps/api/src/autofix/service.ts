/**
 * `@prunae fix`: a minimal, guarded patch for one finding, published purely through GitHub's HTTPS APIs.
 *
 * ```text
 * finding (path, line range, suggestion?) ─► validateAutofixPath ─► file at the PR head (Contents API)
 *   → the finding's lines located again when the head moved since its review (else `stale_head`)
 *   → replacement: the finding's own suggestion, else one mechanical LLM call (`submit_fix`)
 *   → guards: range inside the file, ≤ 80 lines replaced, ≤ 120 lines inserted, no credential in the replacement
 *   → unified diff (redacted) → R2  autofix/<org>/<repo>/<pr>/<jobId>.patch
 *   → suggestion: inline review comment with a ```suggestion block on the finding's lines
 *                 (a line outside the diff is refused by GitHub: the patch goes to the thread instead)
 *   → branch:     blob → tree (on the head commit's tree) → commit (Prunae-Autofix: true) → refs/heads/prunae/fix-pr-<n>-<hash>
 * ```
 *
 * Nothing runs `git`: the Git Data API builds the commit server-side.
 */
import {
  applyLineReplacement,
  buildAutofixBranchName,
  buildAutofixCommitMessage,
  buildUnifiedDiff,
  formatGitHubSuggestion,
  redactAutofixSecrets,
  validateAutofixPath,
  type AutofixPathRejection,
} from "@freecorps/prunae-core";
import { GitHubApiError } from "../github/client.ts";
import type { ReviewGitHub } from "../review/runtime.ts";
import type { LlmRequest, LlmResult } from "../llm/client.ts";
import { parseToolArguments } from "../llm/client.ts";
import type { LlmToolDefinition } from "../llm/types.ts";

export const MAX_REPLACED_LINES = 80;
export const MAX_INSERTED_LINES = 120;
/** Lines of context around the finding shown to the fix model. */
const EXCERPT_RADIUS = 40;

export type AutofixMode = "suggestion" | "branch";

export type AutofixRejection =
  | AutofixPathRejection
  | "stale_head"
  | "branch_exists"
  | "no_target"
  | "file_unavailable"
  | "no_fix"
  | "out_of_range"
  | "too_large"
  | "secret_detected"
  | "no_change";

export interface AutofixTarget {
  findingId: string;
  path: string;
  line: number;
  endLine?: number;
  /** The commit `line..endLine` refers to (the head the review read). */
  reviewedSha?: string;
  title: string;
  body: string;
  /** The finding's committable replacement for `line..endLine`, when the review produced one. */
  suggestion?: string;
  /** The finding's inline comment, for a threaded fallback. */
  githubCommentId?: number;
}

export interface GeneratedFix {
  startLine: number;
  endLine: number;
  replacement: string;
  explanation?: string;
}

export interface GenerateFixInput {
  path: string;
  target: AutofixTarget;
  instruction: string;
  /** Numbered lines of the file around the finding. */
  excerpt: string;
  excerptStart: number;
  excerptEnd: number;
}

export type GenerateFix = (input: GenerateFixInput) => Promise<GeneratedFix | null>;

export interface AutofixRequest {
  jobId: string;
  org: string;
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  /** The PR's head branch (for the compare link of a fix branch). */
  headRef?: string;
  /** `owner/repo` that branch lives in: a fork, or the repository itself. */
  headRepo?: string;
  mode: AutofixMode;
  target: AutofixTarget;
  instruction?: string;
  requestedBy: string;
}

export interface AutofixDeps {
  github: ReviewGitHub;
  bucket: { put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown> };
  generate?: GenerateFix;
  allowWorkflows?: boolean;
}

export type AutofixOutcome =
  | { status: "rejected"; rejection: AutofixRejection; message: string; path: string }
  | {
      status: "completed";
      mode: AutofixMode;
      path: string;
      patch: string;
      r2PatchKey: string;
      linesChanged: number;
      startLine: number;
      endLine: number;
      replacement: string;
      branch?: string;
      commitSha?: string;
      githubCommentId?: number;
      explanation?: string;
    };

const seg = (value: string | number) => encodeURIComponent(String(value));

export function autofixPatchKey(org: string, repoFullName: string, prNumber: number, jobId: string): string {
  return `autofix/${seg(org)}/${seg(repoFullName)}/${seg(prNumber)}/${seg(jobId)}.patch`;
}

function reject(rejection: AutofixRejection, message: string, path: string): AutofixOutcome {
  return { status: "rejected", rejection, message, path };
}

/** `   12 | code` lines of `text` between `from` and `to` (1-based, inclusive). */
export function numberedExcerpt(text: string, from: number, to: number): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (let n = Math.max(1, from); n <= Math.min(lines.length, to); n += 1) out.push(`${String(n).padStart(5)} | ${lines[n - 1] ?? ""}`);
  return out.join("\n");
}

/** Lines of context tried on each side of a block that is not unique on its own. */
const MAX_ANCHOR_CONTEXT = 50;

/**
 * Where lines `start..end` of `before` are in `after` (the new start line), or `null` when that is not certain: the
 * block, with as much context as it takes to be unique in `before`, must occur exactly once in `after`.
 */
export function relocateLines(before: string, after: string, start: number, end: number): number | null {
  if (before === after) return start;
  const [from, to] = [before, after].map((text) => text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")) as [string[], string[]];
  if (start < 1 || end < start || end > from.length) return null;
  const find = (lines: readonly string[], block: readonly string[]): number[] => {
    const at: number[] = [];
    for (let i = 0; i + block.length <= lines.length && at.length < 2; i += 1) if (block.every((line, k) => lines[i + k] === line)) at.push(i);
    return at;
  };
  for (let context = 0; context <= MAX_ANCHOR_CONTEXT; context += 1) {
    const first = Math.max(0, start - 1 - context);
    const block = from.slice(first, end + context);
    const [match, second] = find(to, block);
    if (match === undefined) return null;
    if (second === undefined && find(from, block).length === 1) return match + (start - first);
  }
  return null;
}

/** The Git mode of a file, read one directory at a time (a recursive listing is cut short on large repositories). */
async function modeOf(github: ReviewGitHub, owner: string, repo: string, treeSha: string, path: string): Promise<string | null> {
  let sha = treeSha;
  let mode: string | null = null;
  for (const name of path.split("/")) {
    const entry = (await github.getRepoTree(owner, repo, sha, false)).entries.find((e) => e.path === name);
    if (!entry) return null;
    sha = entry.sha;
    mode = entry.mode;
  }
  return mode;
}

/** The patch in a code block whose fence is longer than any backtick run inside it. */
function diffBlock(patch: string): string {
  const shown = patch.length > 6_000 ? `${patch.slice(0, 6_000)}\n… (truncated)` : patch.trimEnd();
  const fence = "`".repeat(Math.max(3, ...Array.from(shown.matchAll(/`+/g), (m) => m[0].length + 1)));
  return `${fence}diff\n${shown}\n${fence}`;
}

/** Generates, guards, archives and publishes one fix. GitHub / R2 errors propagate (the caller records them). */
export async function runAutofix(request: AutofixRequest, deps: AutofixDeps): Promise<AutofixOutcome> {
  let { target } = request;
  const pathCheck = validateAutofixPath(target.path, { allowWorkflows: deps.allowWorkflows === true });
  if (!pathCheck.ok) return reject(pathCheck.reason, `Refusing to modify \`${target.path}\`: ${pathCheck.message}.`, target.path);
  const path = pathCheck.path;

  const file = await deps.github.getFileContent(request.owner, request.repo, path, request.headSha);
  if (file?.kind !== "text") return reject("file_unavailable", `\`${path}\` is not a readable text file at ${request.headSha.slice(0, 12)}.`, path);
  const original = file.text;
  const lineCount = original.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;

  if (target.reviewedSha !== undefined && target.reviewedSha !== request.headSha) {
    const reviewed = await deps.github.getFileContent(request.owner, request.repo, path, target.reviewedSha);
    const end = target.endLine ?? target.line;
    const line = reviewed?.kind === "text" ? relocateLines(reviewed.text, original, target.line, end) : null;
    if (line === null) {
      return reject("stale_head", `The pull request changed since this finding was posted, and I couldn't find its original lines in \`${path}\`. Run \`@prunae review\` for current findings.`, path);
    }
    target = { ...target, line, ...(target.endLine !== undefined ? { endLine: line + end - target.line } : {}) };
  }

  let fix: GeneratedFix | null = null;
  if (target.suggestion !== undefined && !request.instruction) {
    fix = { startLine: target.line, endLine: target.endLine ?? target.line, replacement: target.suggestion };
  } else if (deps.generate) {
    const excerptStart = Math.max(1, target.line - EXCERPT_RADIUS);
    const excerptEnd = Math.min(lineCount, (target.endLine ?? target.line) + EXCERPT_RADIUS);
    fix = await deps.generate({
      path,
      target,
      instruction: request.instruction ?? "",
      excerpt: numberedExcerpt(original, excerptStart, excerptEnd),
      excerptStart,
      excerptEnd,
    });
    // A generated fix must stay inside the excerpt the model saw.
    if (fix && (fix.startLine < excerptStart || fix.endLine > excerptEnd)) {
      return reject("out_of_range", `The proposed fix edits lines ${fix.startLine}-${fix.endLine}, outside the finding's neighbourhood.`, path);
    }
  } else if (target.suggestion !== undefined) {
    fix = { startLine: target.line, endLine: target.endLine ?? target.line, replacement: target.suggestion };
  }
  if (!fix) return reject("no_fix", "I couldn't produce a minimal, verifiable fix for this finding.", path);

  if (!Number.isInteger(fix.startLine) || !Number.isInteger(fix.endLine) || fix.startLine < 1 || fix.endLine < fix.startLine || fix.endLine > lineCount) {
    return reject("out_of_range", `Lines ${fix.startLine}-${fix.endLine} are outside \`${path}\` (${lineCount} lines).`, path);
  }
  const replaced = fix.endLine - fix.startLine + 1;
  const inserted = fix.replacement === "" ? 0 : fix.replacement.replace(/\n$/, "").split("\n").length;
  if (replaced > MAX_REPLACED_LINES || inserted > MAX_INSERTED_LINES) {
    return reject("too_large", `The fix would replace ${replaced} line(s) with ${inserted}; autofix only applies minimal patches.`, path);
  }
  if (redactAutofixSecrets(fix.replacement).redactions > 0) {
    return reject("secret_detected", "The proposed fix contains what looks like a credential, so it was not published.", path);
  }

  const updated = applyLineReplacement(original, fix.startLine, fix.endLine, fix.replacement);
  if (updated === original) return reject("no_change", "The proposed fix does not change the file.", path);
  const patch = redactAutofixSecrets(buildUnifiedDiff(path, original, updated)).text;
  const r2PatchKey = autofixPatchKey(request.org, `${request.owner}/${request.repo}`, request.prNumber, request.jobId);
  await deps.bucket.put(r2PatchKey, patch, { httpMetadata: { contentType: "text/x-diff; charset=utf-8" } });
  const linesChanged = patch.split("\n").filter((l) => /^[+-](?![+-]{2} )/.test(l)).length;

  const allowed = request.mode === "branch" && await deps.github.canWrite?.(request.owner, request.repo, request.requestedBy).catch(() => false);
  const mode: AutofixMode = allowed ? "branch" : "suggestion";
  const base = {
    status: "completed" as const,
    mode,
    path,
    patch,
    r2PatchKey,
    linesChanged,
    startLine: fix.startLine,
    endLine: fix.endLine,
    replacement: fix.replacement,
    ...(fix.explanation ? { explanation: fix.explanation.slice(0, 1_000) } : {}),
  };

  if (mode === "suggestion") {
    const { startLine, endLine, explanation, replacement } = fix;
    const body = (change: string) => [
      `🛠️ **Prunae autofix** — ${target.title}`,
      explanation ? `\n${explanation.trim().slice(0, 1_000)}` : "",
      "",
      change,
      "",
      `<sub>Requested by @${request.requestedBy}. Review it before committing.</sub>`,
    ].join("\n");
    if (deps.github.createReviewComment) {
      try {
        const comment = await deps.github.createReviewComment(request.owner, request.repo, request.prNumber, {
          body: body(formatGitHubSuggestion(replacement)),
          commitId: request.headSha,
          path,
          line: endLine,
          ...(startLine !== endLine ? { startLine } : {}),
        });
        return { ...base, githubCommentId: comment.id };
      } catch (error) {
        // 422: the lines are not part of the PR's diff.
        if (!(error instanceof GitHubApiError) || error.status !== 422) throw error;
      }
    }
    // Shown as a diff: a suggestion in a reply would apply to the thread's lines, which may not be the fix's.
    if (deps.github.replyToReviewComment && target.githubCommentId !== undefined) {
      const reply = await deps.github.replyToReviewComment(request.owner, request.repo, request.prNumber, target.githubCommentId, body(diffBlock(patch)));
      return { ...base, githubCommentId: reply.id };
    }
    if (deps.github.createIssueComment) {
      const posted = await deps.github.createIssueComment(request.owner, request.repo, request.prNumber, body(diffBlock(patch)));
      return { ...base, githubCommentId: posted.id };
    }
    throw new Error("the GitHub adapter cannot post review comments");
  }

  // Branch mode: blob → tree → commit → ref, all through the Git Data API.
  const gh = deps.github;
  if (!gh.createBlob || !gh.getGitCommit || !gh.createTree || !gh.createCommit || !gh.createRef || !gh.getRef) {
    throw new Error("the GitHub adapter cannot create commits");
  }
  const branch = buildAutofixBranchName(request.prNumber, `${target.findingId}@${request.headSha}`);
  const head = await gh.getGitCommit(request.owner, request.repo, request.headSha);
  // The Contents API follows a symlink, so only the tree tells whether this path is the file itself.
  const fileMode = await modeOf(gh, request.owner, request.repo, head.treeSha, path);
  if (fileMode !== "100644" && fileMode !== "100755") return reject("file_unavailable", `\`${path}\` is not a regular file.`, path);
  const blob = await gh.createBlob(request.owner, request.repo, `${file.bom ? "\ufeff" : ""}${updated}`);
  const tree = await gh.createTree(request.owner, request.repo, head.treeSha, [{ path, mode: fileMode, type: "blob", sha: blob.sha }]);
  const commit = await gh.createCommit(request.owner, request.repo, {
    message: buildAutofixCommitMessage({
      title: target.title,
      prNumber: request.prNumber,
      ...(fix.explanation ? { body: fix.explanation } : {}),
      trailers: { "Prunae-Finding": target.findingId, "Requested-By": request.requestedBy },
    }),
    tree: tree.sha,
    parents: [request.headSha],
  });
  const existing = await gh.getRef(request.owner, request.repo, `heads/${branch}`);
  if (existing) return reject("branch_exists", "A fix branch already exists. Refusing to overwrite it.", path);
  const current = await gh.getPullRequest(request.owner, request.repo, request.prNumber);
  if (current.state !== "open" || current.head.sha !== request.headSha) return reject("stale_head", "The PR changed. Request a fresh fix.", path);
  await gh.createRef(request.owner, request.repo, `refs/heads/${branch}`, commit.sha);

  let githubCommentId: number | undefined;
  if (gh.createIssueComment) {
    const forkOwner = request.headRepo && request.headRepo.toLowerCase() !== `${request.owner}/${request.repo}`.toLowerCase() ? `${request.headRepo.split("/")[0]}:` : "";
    const compare = request.headRef
      ? `https://github.com/${request.owner}/${request.repo}/compare/${forkOwner}${encodeURIComponent(request.headRef)}...${branch.split("/").map(encodeURIComponent).join("/")}`
      : `https://github.com/${request.owner}/${request.repo}/tree/${branch.split("/").map(encodeURIComponent).join("/")}`;
    const posted = await gh.createIssueComment(
      request.owner,
      request.repo,
      request.prNumber,
      [
        `@${request.requestedBy} 🛠️ Pushed a fix for **${target.title}** to \`${branch}\` (commit ${commit.sha.slice(0, 12)}, ${linesChanged} line(s) in \`${path}\`).`,
        "",
        `[Compare the fix](${compare}) and merge it into your branch if it looks right.`,
        "",
        diffBlock(patch),
      ].join("\n"),
    );
    githubCommentId = posted.id;
  }
  return { ...base, branch, commitSha: commit.sha, ...(githubCommentId !== undefined ? { githubCommentId } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// LLM fix generation (one mechanical call, tool-forced)
// ---------------------------------------------------------------------------------------------------------------

export const AUTOFIX_SYSTEM_PROMPT = [
  "You are Prunae's autofix engine. You receive one code-review finding and the numbered lines of the file around it.",
  "Produce the SMALLEST change that fixes the finding: replace a contiguous range of the shown lines.",
  "Keep the file's style and indentation exactly. Never add credentials, never touch unrelated code, never add comments",
  "explaining the fix. If the finding is not real or cannot be fixed locally, call submit_fix with replacement null.",
  "Answer only by calling submit_fix.",
].join(" ");

export const SUBMIT_FIX_TOOL: LlmToolDefinition = {
  name: "submit_fix",
  description: "Replace lines start_line..end_line (inclusive, 1-based, from the numbered excerpt) with `replacement`.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["start_line", "end_line", "replacement", "explanation"],
    properties: {
      start_line: { type: "integer" },
      end_line: { type: "integer" },
      replacement: { type: ["string", "null"], description: "The new lines, without line numbers. null: no safe fix." },
      explanation: { type: "string", description: "One sentence: what the fix changes." },
    },
  },
};

export function buildFixPrompt(input: GenerateFixInput): string {
  return [
    `File: ${input.path}`,
    `Finding (lines ${input.target.line}${input.target.endLine && input.target.endLine !== input.target.line ? `-${input.target.endLine}` : ""}): ${input.target.title}`,
    input.target.body.slice(0, 2_000),
    input.instruction ? `\nDeveloper instruction: ${input.instruction.slice(0, 500)}` : "",
    "",
    `Lines ${input.excerptStart}-${input.excerptEnd}:`,
    "```",
    input.excerpt,
    "```",
  ].join("\n");
}

/** A {@link GenerateFix} over one tool-forced, non-thinking LLM call. */
export function llmFixGenerator(model: string, complete: (request: LlmRequest) => Promise<LlmResult>): GenerateFix {
  return async (input) => {
    const result = await complete({
      model,
      reasoningMode: "none",
      messages: [
        { role: "system", content: AUTOFIX_SYSTEM_PROMPT },
        { role: "user", content: buildFixPrompt(input) },
      ],
      tools: [SUBMIT_FIX_TOOL],
      toolChoice: { name: SUBMIT_FIX_TOOL.name },
      maxOutputTokens: 3_000,
      temperature: 0,
      deadlineMs: 90_000,
    });
    const call = result.toolCalls.find((c) => c.name === SUBMIT_FIX_TOOL.name);
    if (!call) return null;
    let args: { start_line?: unknown; end_line?: unknown; replacement?: unknown; explanation?: unknown };
    try {
      args = parseToolArguments(call);
    } catch {
      return null;
    }
    if (typeof args.replacement !== "string" || typeof args.start_line !== "number" || typeof args.end_line !== "number") return null;
    // Models sometimes echo the excerpt's line-number gutter: strip it when every line carries one.
    let replacement = args.replacement;
    const lines = replacement.split("\n");
    if (lines.every((l) => l === "" || /^\s*\d+ \| /.test(l))) replacement = lines.map((l) => l.replace(/^\s*\d+ \| /, "")).join("\n");
    return {
      startLine: Math.trunc(args.start_line),
      endLine: Math.trunc(args.end_line),
      replacement,
      ...(typeof args.explanation === "string" ? { explanation: args.explanation } : {}),
    };
  };
}
