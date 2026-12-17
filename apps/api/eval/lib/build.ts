/**
 * `eval build`: turns the curated labels into frozen fixtures.
 *
 * For each labelled PR:
 * 1. Base: `baseSha` when pinned. Otherwise, when the reviewed commit is still in the PR's history, the merge base of
 *    the PR's base and that commit (what GitHub showed). When it was force-pushed away (rebased stacks), walk the
 *    reviewed commit's history while commit subjects match the PR's final commits; the parent of the oldest match is
 *    the base. That keeps a rebased parent branch's changes out of the diff.
 * 2. Diff base..reviewedSha, minus the sections the pipeline would skip; PRs above `maxDiffBytes` are skipped.
 * 3. Head files: labelled and changed files, one hop of their relative imports, sibling tests (`planSnapshot`).
 */
import { DIFF_ACCEPT, RAW_ACCEPT, encodePath, ghJson, ghText, type GhCommit, type GhCompare, type GhPull, type GhTree } from "./github.ts";
import { DATASET_LIMITS, assembleFixture, planSnapshot, trimDiff } from "./dataset.ts";
import { validateFixture, validateLabelFile } from "./labels.ts";
import type { BaseStrategy, EvalFixture, LabelFile, LabelledPr } from "./types.ts";

export interface BuildOptions {
  only?: ReadonlySet<string>;
  maxDiffBytes?: number;
  log?: (line: string) => void;
}

export interface BuildOutcome {
  id: string;
  fixture?: EvalFixture;
  skipped?: string;
}

const subject = (message: string) => message.split("\n", 1)[0]!.trim();

function resolveBase(repo: string, pull: GhPull, pr: LabelledPr): { sha: string; strategy: BaseStrategy } {
  if (pr.baseSha) return { sha: pr.baseSha, strategy: "pinned" };
  const commits = ghJson<GhCommit[]>(`repos/${repo}/pulls/${pr.pr}/commits?per_page=100`);
  const mergeBase = () => ghJson<GhCompare>(`repos/${repo}/compare/${pull.base.sha}...${pr.reviewedSha}`).merge_base_commit.sha;
  if (commits.some((c) => c.sha === pr.reviewedSha)) return { sha: mergeBase(), strategy: "merge-base" };
  const subjects = new Set(commits.map((c) => subject(c.commit.message)));
  const history = ghJson<GhCommit[]>(`repos/${repo}/commits?sha=${pr.reviewedSha}&per_page=100`);
  let oldest: GhCommit | undefined;
  for (const commit of history) {
    if (!subjects.has(subject(commit.commit.message))) break;
    oldest = commit;
  }
  const parent = oldest?.parents[0]?.sha;
  return parent ? { sha: parent, strategy: "rewritten-history" } : { sha: mergeBase(), strategy: "merge-base" };
}

export function buildPr(repo: string, pr: LabelledPr, options: BuildOptions = {}): BuildOutcome {
  const short = repo.split("/")[1] ?? repo;
  const id = `${short}#${pr.pr}`;
  const pull = ghJson<GhPull>(`repos/${repo}/pulls/${pr.pr}`);
  const base = resolveBase(repo, pull, pr);
  const raw = ghText(`repos/${repo}/compare/${base.sha}...${pr.reviewedSha}`, { accept: DIFF_ACCEPT });
  const trimmed = trimDiff(raw);
  const bytes = Buffer.byteLength(trimmed.diff);
  const max = pr.maxDiffKiB !== undefined ? pr.maxDiffKiB * 1024 : (options.maxDiffBytes ?? DATASET_LIMITS.maxDiffBytes);
  if (trimmed.kept.length === 0) return { id, skipped: "no reviewable files" };
  if (bytes > max) return { id, skipped: `reviewable diff is ${Math.round(bytes / 1024)} KiB (> ${Math.round(max / 1024)} KiB)` };

  const tree = ghJson<GhTree>(`repos/${repo}/git/trees/${pr.reviewedSha}?recursive=1`);
  const sizes = new Map(tree.tree.filter((t) => t.type === "blob").map((t) => [t.path, t.size ?? 0]));
  const fetchFile = (path: string) => ghText(`repos/${repo}/contents/${encodePath(path)}?ref=${pr.reviewedSha}`, { accept: RAW_ACCEPT });
  const changed = trimmed.kept.filter((p) => sizes.has(p));
  const contents = new Map<string, string>();
  for (const path of changed) if ((sizes.get(path) ?? Infinity) <= DATASET_LIMITS.maxFileBytes) contents.set(path, fetchFile(path));
  const paths = planSnapshot({ changed, labelled: pr.labels.map((l) => l.path), tree: sizes, contents });
  const files = paths.map((path) => ({ path, content: contents.get(path) ?? fetchFile(path) }));

  const fixture = assembleFixture({
    repoFullName: repo,
    prUrl: pull.html_url,
    title: pull.title,
    createdAt: Date.parse(pull.created_at),
    pr,
    baseSha: base.sha,
    baseStrategy: base.strategy,
    diff: trimmed.diff,
    droppedDiffFiles: trimmed.dropped.length,
    files,
  });
  const errors = validateFixture(fixture);
  if (errors.length) return { id, skipped: `invalid fixture: ${errors.slice(0, 3).join("; ")}` };
  options.log?.(`${id}: base=${base.strategy} diff=${Math.round(bytes / 1024)}KiB files=${fixture.bundle.files.length} labels=${fixture.labels.length} offDiff=${fixture.labels.filter((l) => !l.inDiff).length}`);
  return { id, fixture };
}

export function buildLabelFile(file: LabelFile, options: BuildOptions = {}): BuildOutcome[] {
  const errors = validateLabelFile(file);
  if (errors.length) throw new Error(`invalid label file for ${file.repo}:\n  ${errors.join("\n  ")}`);
  const short = file.repo.split("/")[1] ?? file.repo;
  const out: BuildOutcome[] = [];
  for (const pr of file.prs) {
    const id = `${short}#${pr.pr}`;
    if (options.only && !options.only.has(id) && !options.only.has(short)) continue;
    try {
      out.push(buildPr(file.repo, pr, options));
    } catch (error) {
      out.push({ id, skipped: `fetch failed: ${error instanceof Error ? error.message.split("\n", 1)[0] : String(error)}` });
    }
  }
  return out;
}
