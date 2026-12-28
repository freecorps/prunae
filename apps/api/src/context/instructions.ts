import { matchGlob } from "@freecorps/prunae-core";
import type { SnapshotCache, SnapshotTree } from "./snapshotCache.ts";

/**
 * Hierarchical repository instructions for a review part.
 *
 * Every directory from the repository root down to each changed file's directory may hold instruction files. They are
 * returned root-first, so a later (deeper, more specific) file refines or overrides an earlier one, mirroring how
 * `AGENTS.md` files are conventionally scoped.
 */

/** Looked up in this order inside each directory. */
export const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "REVIEW.md", ".prunae.yaml", ".prunae.yml"] as const;

export interface InstructionFile {
  path: string;
  /** Directory the file applies to; `""` is the repository root. */
  dir: string;
  name: string;
  text: string;
  /** Directory depth: 0 for the root. */
  depth: number;
}

/** A row of the tenant `learnedRules` table (or anything shaped like one). */
export interface LearnedRuleInput {
  id?: string;
  repoId?: string;
  pathGlob?: string;
  rule: string;
  rationale?: string;
  source?: "manual" | "feedback" | "peer-recall";
  active: boolean;
  hitCount?: number;
}

export interface ResolvedInstructions {
  files: InstructionFile[];
  rules: LearnedRuleInput[];
}

function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** Every directory from the root down to each path's directory, root first, then by depth and name. */
export function instructionDirectories(paths: Iterable<string>): string[] {
  const dirs = new Set<string>([""]);
  for (const path of paths) {
    const segments = dirname(path.replace(/^\/+/, "")).split("/").filter(Boolean);
    for (let k = 1; k <= segments.length; k += 1) dirs.add(segments.slice(0, k).join("/"));
  }
  const depth = (d: string): number => (d === "" ? 0 : d.split("/").length);
  return [...dirs].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

export interface LoadInstructionsOptions {
  /**
   * The repo tree at `sha`. When given (and not truncated), only files that exist are fetched, so absent instruction
   * files never cost a GitHub call. Without it every candidate is probed (misses are cached in R2 regardless).
   */
  tree?: SnapshotTree;
  fileNames?: readonly string[];
}

/** Loads the instruction files that apply to `changedPaths` at `sha`, root first. */
export async function loadInstructionFiles(
  cache: Pick<SnapshotCache, "getFiles">,
  sha: string,
  changedPaths: Iterable<string>,
  options: LoadInstructionsOptions = {},
): Promise<InstructionFile[]> {
  const names = options.fileNames ?? INSTRUCTION_FILE_NAMES;
  const present = options.tree && !options.tree.truncated ? new Set(options.tree.files.map((f) => f.path)) : null;
  const candidates: Array<{ path: string; dir: string; name: string; depth: number }> = [];
  for (const dir of instructionDirectories(changedPaths)) {
    for (const name of names) {
      const path = dir ? `${dir}/${name}` : name;
      if (present && !present.has(path)) continue;
      candidates.push({ path, dir, name, depth: dir === "" ? 0 : dir.split("/").length });
    }
  }
  const files = await cache.getFiles(
    sha,
    candidates.map((c) => c.path),
  );
  const out: InstructionFile[] = [];
  candidates.forEach((c, k) => {
    const file = files[k];
    if (file?.kind === "text" && file.text.trim() !== "") out.push({ ...c, text: file.text });
  });
  return out;
}

export interface SelectRulesOptions {
  /** Only rules with no `repoId` or this `repoId` apply. */
  repoId?: string;
}

/**
 * Active learned rules that apply to at least one of `paths`: repo-wide rules (no `pathGlob`) first, then
 * path-scoped ones; within each group by `hitCount` (desc) and rule text, so the order is deterministic.
 */
export function selectLearnedRules(
  rules: readonly LearnedRuleInput[],
  paths: readonly string[],
  options: SelectRulesOptions = {},
): LearnedRuleInput[] {
  const matched = rules.filter((r) => {
    if (!r.active || r.rule.trim() === "") return false;
    if (r.repoId !== undefined && options.repoId !== undefined && r.repoId !== options.repoId) return false;
    if (r.repoId !== undefined && options.repoId === undefined) return false;
    if (r.pathGlob === undefined || r.pathGlob.trim() === "") return true;
    const glob = r.pathGlob;
    return paths.some((p) => matchGlob(glob, p));
  });
  const scoped = (r: LearnedRuleInput): number => (r.pathGlob && r.pathGlob.trim() !== "" ? 1 : 0);
  return matched.sort(
    (a, b) => scoped(a) - scoped(b) || (b.hitCount ?? 0) - (a.hitCount ?? 0) || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0),
  );
}

/** Instruction files plus matching learned rules for a set of changed paths. */
export async function resolveInstructions(
  cache: Pick<SnapshotCache, "getFiles">,
  sha: string,
  paths: readonly string[],
  rules: readonly LearnedRuleInput[] = [],
  options: LoadInstructionsOptions & SelectRulesOptions = {},
): Promise<ResolvedInstructions> {
  const files = await loadInstructionFiles(cache, sha, paths, options);
  return { files, rules: selectLearnedRules(rules, paths, options) };
}
