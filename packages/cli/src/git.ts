/** Reads the local changes. Only `git` runs, with fixed arguments and no shell; nothing in the repository is written. */
import { spawn } from "node:child_process";
import { diffFilePath, matchGlob, parseLocalDiff, type DiffFile } from "@freecorps/prunae-core";
import { CliError } from "./errors.ts";

// Windows looks for programs in the current folder first: never run a `git.exe` the repository carries. The lookup reads
// this process's environment, not the one given to the child.
if (process.platform === "win32") process.env.NoDefaultCurrentDirectoryInExePath = "1";

const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

interface GitResult {
  code: number;
  stdout: string;
}

function git(cwd: string, args: readonly string[]): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) child.kill();
      else chunks.push(chunk);
    });
    child.on("error", () => reject(new CliError("git_unavailable", "Git could not be started. Install it and make sure it is on your PATH.")));
    child.on("close", code => {
      if (size > MAX_OUTPUT_BYTES) reject(new CliError("too_large", "The changes are too large. Review fewer files at a time."));
      else resolve({ code: code ?? 1, stdout: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

async function read(cwd: string, args: readonly string[], failure: string): Promise<string> {
  const { code, stdout } = await git(cwd, args);
  if (code !== 0) throw new CliError("git_failed", failure);
  return stdout;
}

/** `owner/name` of a GitHub remote, or `null`. The URL itself may hold credentials: never show it. */
export function repositoryOf(remote: string): string | null {
  const match = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]*@)?(?:www\.|ssh\.)?github\.com(?::\d+)?\/|(?:[^@/]+@)?github\.com:\/?)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

export interface LocalFile {
  path: string;
  additions: number;
  deletions: number;
}

export type LeftOutReason = "binary" | "ignored by Git" | "--exclude";

export interface LocalChanges {
  baseSha: string;
  /** Whether a remote branch has the base commit, as of the last fetch. */
  baseIsPushed: boolean;
  diff: string;
  files: LocalFile[];
  leftOut: { path: string; reason: LeftOutReason }[];
  /** `--exclude` globs that match no changed file: probably a typo, so what they name may be sent. */
  unusedExcludes: string[];
  /** Files Git does not track yet. They are never sent. */
  untracked: number;
}

/** Diff text that does not depend on the person's Git settings. */
const DIFF = [
  "-c", "diff.suppressBlankEmpty=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "-c", "core.quotePath=true",
  "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--src-prefix=a/", "--dst-prefix=b/", "--find-renames",
  "--unified=3", "--inter-hunk-context=0", "--submodule=short", "--diff-algorithm=histogram",
];

export async function findRoot(cwd: string): Promise<string> {
  const root = await read(cwd, ["rev-parse", "--show-toplevel"], "This folder is not inside a Git working tree.");
  return root.replace(/\r?\n$/, "");
}

export async function findRepository(root: string): Promise<string> {
  const { code, stdout } = await git(root, ["remote", "get-url", "origin"]);
  const repository = code === 0 ? repositoryOf(stdout) : null;
  if (!repository) throw new CliError("unknown_repository", 'The "origin" remote is not a GitHub repository. Name it with --repo owner/name.');
  return repository;
}

export async function readChanges(root: string, options: { staged: boolean; base?: string; exclude: readonly string[] }): Promise<LocalChanges> {
  const commit = async (ref: string) => {
    const { code, stdout } = await git(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]);
    return code === 0 ? stdout.trim() : null;
  };
  const head = await commit("HEAD");
  if (!head) throw new CliError("no_commits", "This repository has no commits yet.");
  let baseSha = head;
  if (options.base !== undefined) {
    const base = await commit(options.base);
    if (!base) throw new CliError("unknown_base", `There is no commit named "${options.base}" here.`);
    const merged = await git(root, ["merge-base", base, head]);
    if (merged.code !== 0) throw new CliError("unknown_base", `Your branch and "${options.base}" have no commit in common.`);
    baseSha = merged.stdout.trim();
  }
  if (await read(root, ["ls-files", "--unmerged", "-z"], "Git could not list the files.")) {
    throw new CliError("unmerged", "Some files have merge conflicts. Resolve them first.");
  }

  const [text, untracked, ignoredList, remotes] = await Promise.all([
    read(root, [...DIFF, ...(options.staged ? ["--cached"] : []), baseSha, "--"], "Git could not compare the changes."),
    read(root, ["ls-files", "--others", "--exclude-standard", "-z"], "Git could not list the files."),
    // A file can be tracked although .gitignore names it. The base's files count too: some were deleted since. Not
    // `git check-ignore`: it refuses paths under what is now a symbolic link.
    read(root, ["ls-files", "--cached", "--ignored", "--exclude-standard", `--with-tree=${baseSha}`, "-z"], "Git could not check which files are ignored."),
    git(root, ["for-each-ref", "--count=1", "--format=%(refname)", `--contains=${baseSha}`, "refs/remotes"]),
  ]);
  // Lines of code start with a space, + or -, so only a header starts a line with "diff --git ".
  const chunks: { chunk: string; file: DiffFile; path: string }[] = [];
  for (const part of text.split(/(?<=\n)(?=diff --git )/).filter(part => part !== "")) {
    // A change of type is a deletion and an addition of one path: one file, sent or left out as a whole.
    const last = chunks.at(-1);
    const joined = last?.file.status === "deleted" ? parseLocalDiff(last.chunk + part) : [];
    const whole = joined.length === 1;
    const file = whole ? joined[0] : parseLocalDiff(part)[0];
    if (!file) throw new CliError("git_failed", "Git's comparison could not be read.");
    if (whole) chunks.pop();
    chunks.push({ chunk: whole ? last!.chunk + part : part, file, path: diffFilePath(file) });
  }
  const paths = [...new Set(chunks.flatMap(({ file }) => [file.oldPath, file.newPath]))];
  const ignored = new Set(ignoredList.split("\0"));

  // Git paths use `/`. PowerShell completes paths with `\`, which no Windows file name can hold.
  const globs = options.exclude.map(given => ({ given, glob: process.platform === "win32" ? given.replaceAll("\\", "/") : given }));
  const kept: typeof chunks = [];
  const leftOut: LocalChanges["leftOut"] = [];
  for (const entry of chunks) {
    const names = [entry.file.oldPath, entry.file.newPath];
    const reason: LeftOutReason | null = entry.file.isBinary ? "binary"
      : names.some(name => ignored.has(name)) ? "ignored by Git"
        : globs.some(({ glob }) => names.some(name => matchGlob(glob, name))) ? "--exclude" : null;
    if (reason) leftOut.push({ path: entry.path, reason });
    else kept.push(entry);
  }
  return {
    baseSha,
    baseIsPushed: remotes.code === 0 && remotes.stdout.trim() !== "",
    diff: kept.map(entry => entry.chunk).join(""),
    files: kept.map(({ file, path }) => ({ path, additions: file.additions, deletions: file.deletions })),
    leftOut,
    unusedExcludes: globs.filter(({ glob }) => !paths.some(path => matchGlob(glob, path))).map(({ given }) => given),
    untracked: untracked.split("\0").filter(path => path !== "").length,
  };
}
