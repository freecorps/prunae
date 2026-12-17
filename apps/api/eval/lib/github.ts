/**
 * Read-only GitHub access for the dataset builder, through the authenticated `gh` CLI (Bun/Node only, never the
 * Worker). Responses are cached on disk so rebuilding the dataset repeats no request.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CACHE_DIR } from "./io.ts";

const GH_CACHE = join(CACHE_DIR, "github");

export interface GhOptions {
  accept?: string;
  /** Skip the disk cache (mutable endpoints). */
  fresh?: boolean;
}

/** `gh api <path>` as text. Throws with gh's stderr (which never contains the token). */
export function ghText(path: string, options: GhOptions = {}): string {
  const key = createHash("sha256").update(`${options.accept ?? ""}\n${path}`).digest("hex");
  const file = join(GH_CACHE, key.slice(0, 2), key);
  if (!options.fresh && existsSync(file)) return readFileSync(file, "utf8");
  const args = ["api", path, ...(options.accept ? ["-H", `Accept: ${options.accept}`] : [])];
  const text = execFileSync("gh", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  mkdirSync(join(GH_CACHE, key.slice(0, 2)), { recursive: true });
  writeFileSync(file, text);
  return text;
}

export function ghJson<T>(path: string, options: GhOptions = {}): T {
  return JSON.parse(ghText(path, options)) as T;
}

export const DIFF_ACCEPT = "application/vnd.github.diff";
export const RAW_ACCEPT = "application/vnd.github.raw";

export interface GhPull {
  number: number;
  title: string;
  html_url: string;
  created_at: string;
  base: { sha: string; ref: string };
  head: { sha: string; ref: string };
}

export interface GhCommit {
  sha: string;
  commit: { message: string };
  parents: { sha: string }[];
}

export interface GhCompare {
  merge_base_commit: { sha: string };
}

export interface GhTree {
  truncated: boolean;
  tree: { path: string; type: string; size?: number }[];
}

export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
