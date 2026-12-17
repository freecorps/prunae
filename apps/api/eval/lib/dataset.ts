/**
 * Pure parts of the dataset builder: diff trimming, snapshot file selection and fixture assembly. No I/O, so the
 * tests can pin the fixture shape without the network.
 */
import { diffFilePath, filterDiffFiles, parseUnifiedDiff } from "@freecorps/prunae-core";
import { sanitizeFixture } from "../../src/quality/backtest.ts";
import { anchorableLines, labelInDiff } from "./labels.ts";
import type { BaseStrategy, EvalFixture, EvalLabel, LabelledPr } from "./types.ts";

export const DATASET_LIMITS = {
  /** PRs whose reviewable diff is larger are skipped (the staged runner refuses clipped diffs anyway). */
  maxDiffBytes: 160 * 1024,
  /** Head files archived per fixture (the Quality Lab bundle cap). */
  maxFiles: 40,
  /** Files larger than this are never fetched. */
  maxFileBytes: 64 * 1024,
  /** Total snapshot bytes per fixture. */
  maxSnapshotBytes: 480 * 1024,
} as const;

/** The `diff --git` sections of a unified diff, each with its trailing newline. */
export function splitDiffSections(diff: string): string[] {
  const lines = diff.replace(/\r\n/g, "\n").split("\n");
  const sections: string[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) sections.push(current.join("\n").replace(/\n*$/, "\n"));
      current = [line];
    } else if (current) current.push(line);
  }
  if (current) sections.push(current.join("\n").replace(/\n*$/, "\n"));
  return sections;
}

/** Drops the sections the pipeline would skip anyway (lockfiles, generated, vendored, binary). */
export function trimDiff(diff: string): { diff: string; dropped: string[]; kept: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  let out = "";
  for (const section of splitDiffSections(diff)) {
    const file = parseUnifiedDiff(section)[0];
    if (!file) continue;
    const path = diffFilePath(file);
    if (filterDiffFiles([file]).kept.length === 0) {
      dropped.push(path);
      continue;
    }
    kept.push(path);
    out += section;
  }
  return { diff: out, dropped, kept };
}

const SOURCE_EXT = /\.(?:[cm]?[jt]sx?)$/;
const RESOLVE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", "/index.ts", "/index.tsx", "/index.js"];

/** Relative module specifiers a JS/TS file imports (`./x`, `../y/z`). */
export function relativeImports(content: string): string[] {
  const out = new Set<string>();
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"'\n]+)["']/gm;
  for (const match of content.matchAll(pattern)) if (match[1]) out.add(match[1]);
  return [...out];
}

function joinPath(dir: string, spec: string): string | null {
  const parts = dir ? dir.split("/") : [];
  for (const seg of spec.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/** The repository path a relative import resolves to, or `null`. `.js` specifiers also try their `.ts` source. */
export function resolveImport(fromPath: string, spec: string, tree: ReadonlySet<string>): string | null {
  const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
  const base = joinPath(dir, spec);
  if (base === null) return null;
  const stems = [base, base.replace(/\.(?:[cm]?js|jsx)$/, "")];
  for (const stem of stems) for (const suffix of RESOLVE_SUFFIXES) if (tree.has(stem + suffix)) return stem + suffix;
  return null;
}

/** Test files next to `path` (`x.test.ts`, `x.spec.ts`, `__tests__/x.ts`, `test/x.test.ts`). */
export function siblingTests(path: string, tree: ReadonlySet<string>): string[] {
  const slash = path.lastIndexOf("/");
  const dir = slash >= 0 ? path.slice(0, slash) : "";
  const file = path.slice(slash + 1);
  const dot = file.indexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const prefix = dir ? `${dir}/` : "";
  // Tests under a `test/` or `tests/` folder count only inside the same package (first two path segments).
  const pkg = path.split("/").slice(0, -1).slice(0, 2).join("/") + "/";
  const out: string[] = [];
  if (stem === "index" || stem === "") return out;
  for (const candidate of tree) {
    if (candidate === path) continue;
    const name = candidate.slice(candidate.lastIndexOf("/") + 1);
    const isTest = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.(?:test|spec)\\.`).test(name);
    if (!isTest) continue;
    if (candidate.startsWith(prefix) && (candidate.slice(prefix.length) === name || candidate.slice(prefix.length) === `__tests__/${name}`)) out.push(candidate);
    else if (candidate.startsWith(pkg) && /(?:^|\/)tests?\//.test(candidate)) out.push(candidate);
  }
  return out.sort().slice(0, 3);
}

export interface SnapshotPlanInput {
  /** Changed (kept, not deleted) paths in diff order. */
  changed: readonly string[];
  /** Paths carrying labels; archived first. */
  labelled: readonly string[];
  /** Every blob path at the reviewed commit with its size. */
  tree: ReadonlyMap<string, number>;
  /** Content of the changed files (to follow their imports). */
  contents: ReadonlyMap<string, string>;
}

/**
 * Head files to archive, in priority order: labelled changed files, the other changed files, then one hop of their
 * relative imports and their sibling tests. Bounded by `DATASET_LIMITS`.
 */
export function planSnapshot(input: SnapshotPlanInput): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  const add = (path: string) => {
    if (seen.has(path) || out.length >= DATASET_LIMITS.maxFiles) return;
    const size = input.tree.get(path);
    if (size === undefined || size > DATASET_LIMITS.maxFileBytes || bytes + size > DATASET_LIMITS.maxSnapshotBytes) return;
    seen.add(path);
    bytes += size;
    out.push(path);
  };
  const labelled = new Set(input.labelled);
  const ordered = [...input.changed.filter((p) => labelled.has(p)), ...input.changed.filter((p) => !labelled.has(p))];
  for (const path of ordered) add(path);
  const tree = new Set(input.tree.keys());
  for (const path of ordered) {
    const content = input.contents.get(path);
    if (content === undefined || !SOURCE_EXT.test(path)) continue;
    for (const spec of relativeImports(content)) {
      const resolved = resolveImport(path, spec, tree);
      if (resolved) add(resolved);
    }
  }
  for (const path of ordered) for (const test of siblingTests(path, tree)) add(test);
  return out;
}

export interface AssembleInput {
  repoFullName: string;
  prUrl: string;
  title: string;
  createdAt: number;
  pr: LabelledPr;
  baseSha: string;
  baseStrategy: BaseStrategy;
  diff: string;
  droppedDiffFiles: number;
  files: { path: string; content: string }[];
}

/** The fixture written to `eval/fixtures/`. Labels get stable ids; mustFind labels double as the bundle's ground truth. */
export function assembleFixture(input: AssembleInput): EvalFixture {
  const repo = input.repoFullName.split("/")[1] ?? input.repoFullName;
  const anchors = anchorableLines(input.diff);
  let f = 0;
  let n = 0;
  const labels: EvalLabel[] = input.pr.labels.map((label) => ({
    ...label,
    id: label.kind === "mustFind" ? `f${++f}` : `n${++n}`,
    inDiff: labelInDiff(label, anchors),
  }));
  const bundle = sanitizeFixture(
    {
      name: `${repo}#${input.pr.pr}`,
      repoFullName: input.repoFullName,
      prNumber: input.pr.pr,
      title: input.title,
      headSha: input.pr.reviewedSha,
      baseSha: input.baseSha,
      diff: input.diff,
      files: input.files,
      groundTruth: labels
        .filter((l) => l.kind === "mustFind")
        .map((l) => ({ path: l.path, line: l.line, ...(l.endLine !== undefined ? { endLine: l.endLine } : {}), severity: "medium", category: l.category, title: l.description })),
    },
    `${repo}-${input.pr.pr}`,
    input.createdAt,
  );
  return {
    version: 1,
    id: `${repo}#${input.pr.pr}`,
    repo,
    bundle,
    labels,
    source: { prUrl: input.prUrl, reviewedSha: input.pr.reviewedSha, baseSha: input.baseSha, baseStrategy: input.baseStrategy, droppedDiffFiles: input.droppedDiffFiles },
  };
}
