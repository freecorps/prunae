/**
 * Pure pieces of the worktree tooling (no I/O), kept apart so they are unit tested. The CLI is `scripts/worktree.ts`.
 */

import nodePath, { type PlatformPath } from "node:path";

export interface Ports {
  /** Vite dev server (`apps/web`). */
  web: number;
  /** `ember dev` (`apps/api`), which the Vite proxy forwards `/api`, `/ws`, `/webhooks` and `/health` to. */
  api: number;
}

/** Slot 0 is the main checkout and keeps the ports the project always used. */
export const MAIN_SLOT = 0;
export const MAX_SLOT = 199;
const WEB_BASE = 5185;
const API_MAIN = 8787;
/** Worktree APIs start above 8788, which is `ember dev --dashboard`'s default port. */
const API_WORKTREE_BASE = 8800;

export function portsForSlot(slot: number): Ports {
  if (!Number.isInteger(slot) || slot < MAIN_SLOT || slot > MAX_SLOT) {
    throw new RangeError(`worktree slot must be an integer in [${MAIN_SLOT}, ${MAX_SLOT}], got ${slot}`);
  }
  return slot === MAIN_SLOT
    ? { web: WEB_BASE, api: API_MAIN }
    : { web: WEB_BASE + slot, api: API_WORKTREE_BASE + slot };
}

/** A process recorded by `dev`, identified by pid and start time so a reused pid is never mistaken for it. */
export interface ProcessRecord {
  pid: number;
  started: string;
}

/** A row of the process table. `started` is Unix time in milliseconds. */
export interface RunningProcess {
  pid: number;
  parent: number;
  started: string;
}

/**
 * A recorded process and everything it started, for systems without process groups (Windows). A parent pid stays on a
 * child after the parent died and can be reused since: a child belongs to the recorded process only if it started
 * after it, and before whoever holds that pid now.
 */
export function processTree(all: readonly RunningProcess[], root: ProcessRecord): RunningProcess[] {
  if (root.started === "") return [];
  const holder = all.find((p) => p.pid === root.pid);
  const leader = holder?.started === root.started ? holder : undefined;
  const before = leader || !holder ? Infinity : Number(holder.started);
  const startedBy = (pid: number, from: string) =>
    all.filter((p) => p.parent === pid && p.pid !== pid && Number(p.started) >= Number(from));
  const tree = leader ? [leader] : startedBy(root.pid, root.started).filter((p) => Number(p.started) < before);
  const seen = new Set(tree.map((p) => p.pid));
  // `tree` grows while it is walked.
  for (const p of tree) {
    for (const child of startedBy(p.pid, p.started)) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      tree.push(child);
    }
  }
  return tree;
}

/** One `bun run dev` invocation: its runner, and the services it started (`dev:api` and `dev:web` are two sessions). */
export interface DevRecord {
  runner: ProcessRecord;
  api?: ProcessRecord;
  web?: ProcessRecord;
}

export interface RegistryEntry {
  slot: number;
  sessions?: DevRecord[];
}

/** Shared by every checkout of the clone, in the common `.git` directory (never committed). Keyed by real path. */
export interface Registry {
  version: 1;
  worktrees: Record<string, RegistryEntry>;
}

export function emptyRegistry(): Registry {
  return { version: 1, worktrees: {} };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseProcess(v: unknown): ProcessRecord | undefined {
  if (!isRecord(v) || !Number.isSafeInteger(v.pid) || typeof v.started !== "string") return undefined;
  return { pid: v.pid as number, started: v.started };
}

/** Tolerant: an unreadable file or entry is dropped instead of blocking every checkout. */
export function parseRegistry(text: string | null): Registry {
  if (!text) return emptyRegistry();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return emptyRegistry();
  }
  const out = emptyRegistry();
  if (!isRecord(raw) || !isRecord(raw.worktrees)) return out;
  for (const [path, value] of Object.entries(raw.worktrees)) {
    if (!isRecord(value)) continue;
    const slot = value.slot;
    if (typeof slot !== "number" || !Number.isInteger(slot) || slot < MAIN_SLOT || slot > MAX_SLOT) continue;
    const entry: RegistryEntry = { slot };
    const sessions: DevRecord[] = [];
    for (const raw of Array.isArray(value.sessions) ? value.sessions : []) {
      const runner = isRecord(raw) ? parseProcess(raw.runner) : undefined;
      if (!isRecord(raw) || !runner) continue;
      const session: DevRecord = { runner };
      const api = parseProcess(raw.api);
      const web = parseProcess(raw.web);
      if (api) session.api = api;
      if (web) session.web = web;
      sessions.push(session);
    }
    if (sessions.length) entry.sessions = sessions;
    out.worktrees[path] = entry;
  }
  return out;
}

/**
 * The lowest free worktree slot. `held` are the slots other checkouts keep; `portsFree` probes whether something
 * outside the registry already listens on a slot's ports (e.g. a server started by hand).
 */
export async function pickSlot(
  held: ReadonlySet<number>,
  portsFree: (ports: Ports) => Promise<boolean>,
): Promise<number> {
  for (let slot = MAIN_SLOT + 1; slot <= MAX_SLOT; slot += 1) {
    if (held.has(slot)) continue;
    if (await portsFree(portsForSlot(slot))) return slot;
  }
  throw new Error(
    `no free worktree slot in 1..${MAX_SLOT}: every slot is held by a checkout or its ports are in use. ` +
      "`bun run worktree:list` shows the holders; remove worktrees you no longer need (`worktree:remove`), and " +
      "`worktree:reap` releases deleted ones.",
  );
}

export interface GitWorktree {
  path: string;
  head: string | null;
  /** Short branch name, or null when detached. */
  branch: string | null;
  bare: boolean;
  prunable: boolean;
}

/** Parses `git worktree list --porcelain`. The first record is the main checkout. */
export function parseWorktreeList(text: string): GitWorktree[] {
  const out: GitWorktree[] = [];
  for (const block of text.split(/\n\n+/)) {
    let current: GitWorktree | null = null;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) {
        current = { path: line.slice("worktree ".length), head: null, branch: null, bare: false, prunable: false };
      } else if (!current) {
        continue;
      } else if (line.startsWith("HEAD ")) {
        current.head = line.slice("HEAD ".length);
      } else if (line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      } else if (line === "bare") {
        current.bare = true;
      } else if (line === "prunable" || line.startsWith("prunable ")) {
        current.prunable = true;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

/** One spelling per location, to compare paths: Git writes `C:/x` and Node `C:\x`, and Windows ignores case. */
export function pathKey(path: string, platform: PlatformPath = nodePath): string {
  const full = platform.resolve(path);
  return platform.sep === "\\" ? full.toLowerCase() : full;
}

/** Whether `path` is `root` or below it. Both are real paths. */
export function isInside(root: string, path: string, platform: PlatformPath = nodePath): boolean {
  const rel = platform.relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${platform.sep}`) && !platform.isAbsolute(rel);
}

/** A worktree by full path, directory name or branch. Ambiguous names are refused, never guessed. */
export function findWorktree(
  list: readonly GitWorktree[],
  query: string,
  key: (p: string) => string,
): GitWorktree | null {
  const byPath = list.find((w) => key(w.path) === key(query));
  if (byPath) return byPath;
  const matches = list.filter((w) => w.branch === query || basename(w.path) === query);
  if (matches.length > 1) {
    throw new Error(`"${query}" matches ${matches.length} worktrees: pass the full path instead`);
  }
  return matches[0] ?? null;
}

function basename(path: string): string {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? path
  );
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Branch names may hold `/`; the directory flattens them (`feat/x` → `feat-x`). */
export function worktreeDirName(name: string): string {
  if (!NAME_RE.test(name) || name.includes("..") || name.endsWith("/") || name.endsWith(".lock")) {
    throw new Error(`invalid worktree name "${name}": use letters, digits, ".", "_", "-" and "/"`);
  }
  return name.replaceAll("/", "-");
}

/**
 * `.worktreeinclude` entries: gitignored files a fresh worktree copies from the main checkout. Absolute paths and
 * `..` segments are dropped, so an entry can never write outside the worktree.
 */
export function parseIncludeList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .filter((line) => !line.startsWith("/") && !/^[A-Za-z]:/.test(line) && !line.split(/[\\/]/).includes(".."));
}

export interface ParsedArgs {
  positional: string[];
  flags: Map<string, string | true>;
}

/** `--flag`, `--key value` and `--key=value`; names in `booleans` never consume the next token. */
export function parseArgs(argv: readonly string[], booleans: ReadonlySet<string>): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      flags.set(body.slice(0, eq), body.slice(eq + 1));
      continue;
    }
    const next = argv[i + 1];
    if (booleans.has(body) || next === undefined || next.startsWith("--")) {
      flags.set(body, true);
      continue;
    }
    flags.set(body, next);
    i += 1;
  }
  return { positional, flags };
}
