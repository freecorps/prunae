/**
 * Worktree tooling: every checkout of the clone (the main one and each `git worktree`) runs its own `ember dev` and
 * Vite on its own ports, with its own Ember state under `apps/api/.ember/`. See docs/WORKTREES.md.
 *
 *   bun scripts/worktree.ts <create|setup|dev|list|remove|doctor|cleanup|reap> [options]
 */
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";

import {
  findWorktree,
  MAIN_SLOT,
  parseArgs,
  parseIncludeList,
  parseRegistry,
  parseWorktreeList,
  pickSlot,
  portsForSlot,
  worktreeDirName,
  type DevRecord,
  type GitWorktree,
  type Ports,
  type ProcessRecord,
  type Registry,
  type RegistryEntry,
} from "./worktree/core.ts";

class WorktreeError extends Error {}
const fail = (message: string): never => {
  throw new WorktreeError(message);
};

// ── processes ────────────────────────────────────────────────────────────────

function run(
  cmd: string,
  args: readonly string[],
  opts: SpawnSyncOptions = {},
): { ok: boolean; stdout: string; stderr: string; status: number | null } {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error) fail(`${cmd}: ${r.error.message}`);
  return {
    ok: r.status === 0,
    stdout: String(r.stdout ?? "").trim(),
    stderr: String(r.stderr ?? "").trim(),
    status: r.status,
  };
}

function git(args: readonly string[], cwd: string): string {
  const r = run("git", args, { cwd });
  if (!r.ok) fail(`git ${args.join(" ")}: ${r.stderr || `exit ${r.status}`}`);
  return r.stdout;
}

/** Runs a step with inherited output; a failure stops the command. */
function step(label: string, cmd: string, args: readonly string[], cwd: string): void {
  console.log(`\n▸ ${label}`);
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  if (r.error) fail(`${label}: ${r.error.message}`);
  if (r.status !== 0) fail(`${label} failed (exit ${r.status ?? r.signal})`);
}

/** `ps` start time: together with the pid it names one process, so a reused pid is never signalled. */
function startTime(pid: number): string | null {
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

function recordOf(pid: number | undefined): ProcessRecord | undefined {
  if (pid === undefined) return undefined;
  const started = startTime(pid);
  return started ? { pid, started } : undefined;
}

const alive = (p: ProcessRecord | undefined): p is ProcessRecord => p !== undefined && startTime(p.pid) === p.started;

/** Whether any process is left in the group `pgid`, from one `ps` listing. */
function groupHasMembers(pgid: number): boolean {
  const r = spawnSync("ps", ["-A", "-o", "pgid="], { encoding: "utf8" });
  return r.status === 0 && r.stdout.split("\n").some((line) => Number(line.trim()) === pgid);
}

/**
 * A detached service leads its own process group, and the group outlives its leader: `ember dev`'s workerd keeps
 * running if the `bun` leader dies. So the group counts while it has members, unless the leader pid now belongs to a
 * different process (a pid is never reused while a group with that id still has members, so a running leader with
 * another start time means our group is gone).
 */
function groupAlive(p: ProcessRecord | undefined): p is ProcessRecord {
  if (p === undefined || !groupHasMembers(p.pid)) return false;
  const leader = startTime(p.pid);
  return leader === null || p.started === "" || leader === p.started;
}

const sessionAlive = (d: DevRecord | undefined): boolean =>
  !!d && (alive(d.runner) || groupAlive(d.api) || groupAlive(d.web));

const devAlive = (entry: RegistryEntry | undefined): boolean => (entry?.sessions ?? []).some(sessionAlive);

async function stopSessions(entry: RegistryEntry | undefined): Promise<number> {
  let stopped = 0;
  for (const session of entry?.sessions ?? []) stopped += await stopRecorded(session);
  return stopped;
}

function signal(pid: number, sig: NodeJS.Signals, group: boolean): void {
  try {
    process.kill(group ? -pid : pid, sig);
  } catch {
    // Already gone.
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * SIGTERM, then SIGKILL after 5 s. `api` and `web` lead their own process groups (spawned detached), so the group
 * signal also reaches the workerd and esbuild children they start.
 */
async function stopRecorded(dev: DevRecord): Promise<number> {
  const targets = [
    { p: dev.api, group: true },
    { p: dev.web, group: true },
    { p: dev.runner, group: false },
  ].filter((t): t is { p: ProcessRecord; group: boolean } => t.p !== undefined && t.p.pid !== process.pid);
  const live = (t: { p: ProcessRecord; group: boolean }) => (t.group ? groupAlive(t.p) : alive(t.p));
  const running = targets.filter(live);
  for (const t of running) signal(t.p.pid, "SIGTERM", t.group);
  for (let waited = 0; waited < 5000 && running.some(live); waited += 100) await sleep(100);
  for (const t of running) if (live(t)) signal(t.p.pid, "SIGKILL", t.group);
  return running.length;
}

// ── ports ────────────────────────────────────────────────────────────────────

function canBind(port: number, host: string): Promise<boolean> {
  return new Promise((resolveBind) => {
    const server = createServer();
    server.once("error", (e: NodeJS.ErrnoException) =>
      // A host this machine has no address for (no IPv6) cannot be in use.
      resolveBind(e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT"),
    );
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolveBind(true)));
  });
}

/** Miniflare binds 127.0.0.1; Vite's `localhost` may be ::1. Both must be free. */
async function portFree(port: number): Promise<boolean> {
  return (await canBind(port, "127.0.0.1")) && (await canBind(port, "::1"));
}

const portsFree = async (p: Ports) => (await portFree(p.web)) && (await portFree(p.api));

// ── checkout context ─────────────────────────────────────────────────────────

interface Context {
  /** This checkout's root (real path). */
  root: string;
  /** The main checkout's root (real path). */
  mainRoot: string;
  isMain: boolean;
  /** The clone's common `.git` directory, shared by every worktree. */
  commonDir: string;
}

function context(cwd = process.cwd()): Context {
  const root = realpathSync(git(["rev-parse", "--show-toplevel"], cwd));
  const commonDir = realpathSync(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd));
  const mainRoot = realpathSync(parseWorktreeList(git(["worktree", "list", "--porcelain"], cwd))[0]?.path ?? root);
  return { root, mainRoot, isMain: root === mainRoot, commonDir };
}

const registryFile = (ctx: Context) => join(ctx.commonDir, "prunae-worktrees.json");

function readRegistry(ctx: Context): Registry {
  const file = registryFile(ctx);
  return parseRegistry(existsSync(file) ? readFileSync(file, "utf8") : null);
}

/** Serializes registry writes across checkouts with an exclusive lock directory; a lock older than 30 s is stale. */
async function withRegistry<T>(ctx: Context, fn: (reg: Registry) => T | Promise<T>): Promise<T> {
  const lock = `${registryFile(ctx)}.lock`;
  for (let waited = 0; ; waited += 50) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const age = Date.now() - (lstatSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > 30_000) rmSync(lock, { recursive: true, force: true });
      else if (waited > 30_000) fail(`registry lock ${lock} is held: remove it if no worktree command is running`);
      else await sleep(50);
    }
  }
  try {
    const reg = readRegistry(ctx);
    const out = await fn(reg);
    writeFileSync(registryFile(ctx), `${JSON.stringify(reg, null, 2)}\n`);
    return out;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** The ports this checkout runs on: the fixed main pair, or the slot `setup` reserved. */
function portsOf(ctx: Context, reg = readRegistry(ctx)): Ports | null {
  if (ctx.isMain) return portsForSlot(MAIN_SLOT);
  const entry = reg.worktrees[ctx.root];
  return entry ? portsForSlot(entry.slot) : null;
}

/** Slots held by checkouts that still exist, or whose dev processes are still running. */
function heldSlots(reg: Registry, except: string): Set<number> {
  const held = new Set<number>();
  for (const [path, entry] of Object.entries(reg.worktrees)) {
    if (path === except) continue;
    if (existsSync(path) || devAlive(entry)) held.add(entry.slot);
  }
  return held;
}

// ── commands ─────────────────────────────────────────────────────────────────

async function reserve(ctx: Context): Promise<Ports> {
  return withRegistry(ctx, async (reg) => {
    if (ctx.isMain) {
      reg.worktrees[ctx.root] = { ...reg.worktrees[ctx.root], slot: MAIN_SLOT };
      return portsForSlot(MAIN_SLOT);
    }
    const existing = reg.worktrees[ctx.root];
    if (existing && existing.slot !== MAIN_SLOT) return portsForSlot(existing.slot);
    // A dead checkout's slot is reused only once its entry is gone: drop those first.
    for (const [path, entry] of Object.entries(reg.worktrees)) {
      if (!existsSync(path) && !devAlive(entry)) delete reg.worktrees[path];
    }
    const slot = await pickSlot(heldSlots(reg, ctx.root), portsFree);
    reg.worktrees[ctx.root] = { slot };
    return portsForSlot(slot);
  });
}

/** Copies `.worktreeinclude` entries from the main checkout. Existing files are kept; symlinked targets refused. */
function copyIncludes(ctx: Context): string[] {
  const listFile = join(ctx.mainRoot, ".worktreeinclude");
  if (!existsSync(listFile)) return [];
  const copied: string[] = [];
  for (const entry of parseIncludeList(readFileSync(listFile, "utf8"))) {
    const source = join(ctx.mainRoot, entry);
    const target = join(ctx.root, entry);
    if (!existsSync(source) || existsSync(target) || lstatSync(target, { throwIfNoEntry: false })) continue;
    if (!lstatSync(source).isFile()) continue;
    mkdirSync(dirname(target), { recursive: true });
    const rel = relative(ctx.root, realpathSync(dirname(target)));
    if (rel.startsWith("..") || isAbsolute(rel)) {
      console.warn(`Skipping ${entry}: it resolves outside the worktree.`);
      continue;
    }
    copyFileSync(source, target);
    copied.push(entry);
  }
  return copied;
}

async function setup(opts: { install: boolean }): Promise<void> {
  const ctx = context();
  if (!ctx.isMain) {
    const copied = copyIncludes(ctx);
    if (copied.length) console.log(`Copied from the main checkout: ${copied.join(", ")}`);
  }
  if (opts.install) step("bun install", "bun", ["install"], ctx.root);
  const ports = await reserve(ctx);
  step("ember codegen", "bun", ["run", "--filter", "@freecorps/prunae-api", "codegen"], ctx.root);
  console.log(
    `\n✓ ${ctx.isMain ? "Main checkout" : "Worktree"} ready: web http://localhost:${ports.web}, api http://127.0.0.1:${ports.api}` +
      "\n  bun run dev    # ember dev + Vite on these ports",
  );
}

function pipePrefixed(from: Readable | null, to: Writable, prefix: string): void {
  if (!from) return;
  let pending = "";
  from.setEncoding("utf8");
  from.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) to.write(`${prefix}${line}\n`);
  });
  from.on("end", () => pending && to.write(`${prefix}${pending}\n`));
}

type Service = "api" | "web";

async function dev(only: Service | undefined): Promise<void> {
  const ctx = context();
  const ports = portsOf(ctx) ?? fail("This worktree has no reserved ports: run `bun run worktree:setup` first.");
  const services: Service[] = only ? [only] : ["api", "web"];

  // `dev:api` and `dev:web` may run side by side; only a service that is already up is refused.
  for (const session of readRegistry(ctx).worktrees[ctx.root]?.sessions ?? []) {
    for (const s of services) {
      if (groupAlive(session[s])) {
        fail(
          `${s} is already running for this checkout (dev pid ${session.runner.pid}): ` +
            "`bun run worktree:cleanup` stops it.",
        );
      }
    }
  }
  for (const s of services) {
    if (!(await portFree(ports[s]))) {
      fail(
        `Port ${ports[s]} (${s}) is taken by another process. Not falling back to another port: the proxy and the ` +
          "preview would then reach a different checkout. `bun run worktree:list` shows who runs where.",
      );
    }
  }

  const env = { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1" };
  const record: DevRecord = { runner: recordOf(process.pid) ?? { pid: process.pid, started: "" } };

  let stopping = false;
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    await stopRecorded({ ...record, runner: { pid: process.pid, started: "" } });
    await withRegistry(ctx, (reg) => {
      const entry = reg.worktrees[ctx.root];
      if (entry?.sessions) entry.sessions = entry.sessions.filter((d) => d.runner.pid !== process.pid);
    });
    process.exit(code);
  };
  const start = (s: Service, args: string[], cwd: string, extra: NodeJS.ProcessEnv = {}) => {
    const child = spawn("bun", args, {
      cwd,
      env: { ...env, ...extra },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    pipePrefixed(child.stdout, process.stdout, `[${s}] `);
    pipePrefixed(child.stderr, process.stderr, `[${s}] `);
    if (child.pid !== undefined) {
      // Recorded even when the leader already died: its group (workerd) may not have, and stopRecorded reaches it.
      record[s] = recordOf(child.pid) ?? { pid: child.pid, started: "" };
    }
    // Attached before any await, so an exit during the registry write below is never missed.
    child.on("exit", (code, sig) => {
      if (stopping) return;
      console.error(`[${s}] exited (${code ?? sig}); stopping the rest.`);
      void shutdown(code ?? 1);
    });
  };
  if (services.includes("api")) start("api", ["run", "dev", "--port", String(ports.api)], join(ctx.root, "apps/api"));
  if (services.includes("web")) {
    start("web", ["run", "dev"], join(ctx.root, "apps/web"), {
      PORT: String(ports.web),
      PRUNAE_API_URL: `http://127.0.0.1:${ports.api}`,
    });
  }

  await withRegistry(ctx, (reg) => {
    const entry = reg.worktrees[ctx.root];
    const sessions = (entry?.sessions ?? []).filter(sessionAlive);
    reg.worktrees[ctx.root] = { slot: entry?.slot ?? MAIN_SLOT, sessions: [...sessions, record] };
  });

  console.log(
    `${ctx.isMain ? "main checkout" : `worktree ${ctx.root}`}\n` +
      (services.includes("web") ? `  web  http://localhost:${ports.web}\n` : "") +
      `  api  http://127.0.0.1:${ports.api}${services.includes("api") ? "" : " (not started here)"}`,
  );

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => void shutdown(0));
}

async function cleanup(): Promise<void> {
  const ctx = context();
  const stopped = await stopSessions(readRegistry(ctx).worktrees[ctx.root]);
  await withRegistry(ctx, (reg) => {
    const entry = reg.worktrees[ctx.root];
    if (entry) delete entry.sessions;
  });
  const ports = portsOf(ctx);
  console.log(stopped ? `Stopped ${stopped} dev process(es).` : "No dev processes were running for this checkout.");
  if (ports) {
    for (const s of ["api", "web"] as const) {
      if (!(await portFree(ports[s]))) {
        fail(`Port ${ports[s]} (${s}) is still taken, by a process this checkout did not start. Left alone.`);
      }
    }
  }
}

function list(): void {
  const ctx = context();
  const reg = readRegistry(ctx);
  const worktrees = parseWorktreeList(git(["worktree", "list", "--porcelain"], ctx.root));
  const seen = new Set<string>();
  const rows: string[][] = [["PATH", "BRANCH", "WEB", "API", "DEV"]];
  for (const w of worktrees) {
    const real = existsSync(w.path) ? realpathSync(w.path) : w.path;
    seen.add(real);
    const entry = reg.worktrees[real];
    const ports = real === ctx.mainRoot ? portsForSlot(MAIN_SLOT) : entry ? portsForSlot(entry.slot) : null;
    rows.push([
      w.path + (w.prunable ? " (missing)" : ""),
      w.branch ?? `(detached ${w.head?.slice(0, 7) ?? "?"})`,
      ports ? String(ports.web) : "—",
      ports ? String(ports.api) : "—",
      devAlive(entry) ? "running" : ports ? "stopped" : "not set up",
    ]);
  }
  for (const [path, entry] of Object.entries(reg.worktrees)) {
    if (seen.has(path)) continue;
    const ports = portsForSlot(entry.slot);
    rows.push([
      `${path} (deleted)`,
      "—",
      String(ports.web),
      String(ports.api),
      devAlive(entry) ? "ORPHAN running" : "orphan",
    ]);
  }
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  for (const r of rows)
    console.log(
      r
        .map((c, i) => c.padEnd(widths[i]!))
        .join("  ")
        .trimEnd(),
    );
  if (rows.some((r) => r[4]?.includes("orphan") || r[4]?.includes("ORPHAN"))) {
    console.log("\n`bun run worktree:reap` stops orphans and releases their ports.");
  }
}

/** Stops dev processes of deleted worktrees and releases their slots. */
async function reap(): Promise<void> {
  const ctx = context();
  const live = new Set(
    parseWorktreeList(git(["worktree", "list", "--porcelain"], ctx.root))
      .filter((w) => existsSync(w.path))
      .map((w) => realpathSync(w.path)),
  );
  const reg = readRegistry(ctx);
  let reaped = 0;
  for (const [path, entry] of Object.entries(reg.worktrees)) {
    if (live.has(path)) continue;
    const stopped = await stopSessions(entry);
    console.log(`Released ${path} (slot ${entry.slot})${stopped ? `, stopped ${stopped} process(es)` : ""}.`);
    reaped += 1;
  }
  await withRegistry(ctx, (r) => {
    for (const path of Object.keys(r.worktrees)) if (!live.has(path)) delete r.worktrees[path];
  });
  if (!reaped) console.log("Nothing to reap.");
}

async function remove(query: string | undefined, opts: { force: boolean; deleteBranch: boolean }): Promise<void> {
  if (!query) fail("Usage: bun run worktree:remove <name|branch|path> [--force] [--delete-branch]");
  const ctx = context();
  const all = parseWorktreeList(git(["worktree", "list", "--porcelain"], ctx.root));
  const target = findWorktree(all, query as string, (p) => resolve(p)) ?? fail(`No worktree matches "${query}".`);
  const real = existsSync(target.path) ? realpathSync(target.path) : target.path;
  if (real === ctx.mainRoot) fail("Refusing to remove the main checkout.");
  if (real === ctx.root) fail("Run this from another checkout: the current directory is the worktree being removed.");

  if (existsSync(real) && !opts.force) {
    const dirty = git(["status", "--porcelain", "--untracked-files=no"], real);
    if (dirty) fail(`${target.path} has uncommitted changes:\n${dirty}\nCommit them, or pass --force to discard them.`);
  }
  const entry = readRegistry(ctx).worktrees[real];
  await stopSessions(entry);
  git(["worktree", "remove", ...(opts.force ? ["--force"] : []), target.path], ctx.root);
  await withRegistry(ctx, (reg) => {
    delete reg.worktrees[real];
  });
  console.log(
    `Removed ${target.path}${entry ? ` and released ports ${portsForSlot(entry.slot).web}/${portsForSlot(entry.slot).api}` : ""}.`,
  );
  if (opts.deleteBranch && target.branch) {
    git(["branch", opts.force ? "-D" : "-d", target.branch], ctx.root);
    console.log(`Deleted branch ${target.branch}.`);
  }
}

/** `--path`, then `--into`, then $PRUNAE_WORKTREES_DIR, then `git config prunae.worktreesDir`, then `<main>-worktrees`. */
function worktreesDir(ctx: Context, into: string | undefined): string {
  const expand = (v: string) => (v === "~" || v.startsWith("~/") ? join(process.env.HOME ?? "~", v.slice(1)) : v);
  const configured = run("git", ["config", "--get", "prunae.worktreesDir"], { cwd: ctx.root });
  const raw = into ?? process.env.PRUNAE_WORKTREES_DIR ?? (configured.ok ? configured.stdout : "");
  return raw ? resolve(ctx.mainRoot, expand(raw)) : `${ctx.mainRoot}-worktrees`;
}

async function create(
  name: string | undefined,
  opts: { from?: string; branch?: string; into?: string; path?: string; setup: boolean; install: boolean },
): Promise<void> {
  if (!name)
    fail("Usage: bun run worktree:create <name> [--from <ref>] [--branch <name>] [--into <dir> | --path <dir>]");
  const ctx = context();
  const branch = opts.branch ?? (name as string);
  worktreeDirName(branch);
  const target = opts.path ? resolve(opts.path) : join(worktreesDir(ctx, opts.into), worktreeDirName(name as string));
  if (existsSync(target)) fail(`${target} already exists.`);
  const exists = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: ctx.root }).ok;
  if (exists && opts.from)
    fail(`Branch ${branch} already exists, so --from does not apply: drop it or pick another --branch.`);
  mkdirSync(dirname(target), { recursive: true });
  step(
    `git worktree add ${target}`,
    "git",
    exists ? ["worktree", "add", target, branch] : ["worktree", "add", "-b", branch, target, opts.from ?? "HEAD"],
    ctx.root,
  );
  if (!opts.setup) {
    console.log(`\nCreated ${target}. Run \`bun run worktree:setup\` inside it before \`bun run dev\`.`);
    return;
  }
  step("worktree setup", "bun", ["scripts/worktree.ts", "setup", ...(opts.install ? [] : ["--no-install"])], target);
  console.log(`\ncd ${target}`);
}

async function doctor(): Promise<void> {
  const ctx = context();
  const reg = readRegistry(ctx);
  const ports = portsOf(ctx, reg);
  const sessions = (reg.worktrees[ctx.root]?.sessions ?? []).filter(sessionAlive);
  const running = sessions.length > 0;
  let failed = false;
  const check = (ok: boolean, label: string, hint = "") => {
    if (!ok) failed = true;
    console.log(`${ok ? "✓" : "✗"} ${label}${!ok && hint ? `\n    ${hint}` : ""}`);
  };
  const note = (label: string) => console.log(`· ${label}`);

  note(`${ctx.isMain ? "main checkout" : "worktree"} ${ctx.root}`);
  check(
    ports !== null,
    ports ? `ports reserved: web ${ports.web}, api ${ports.api}` : "ports reserved",
    "run `bun run worktree:setup`",
  );
  check(existsSync(join(ctx.root, "node_modules")), "dependencies installed", "run `bun install`");
  check(
    existsSync(join(ctx.root, "apps/api/ember/_generated")),
    "ember codegen output present",
    "run `bun run worktree:setup`",
  );
  const state = join(ctx.root, "apps/api/.ember");
  check(
    !existsSync(state) || realpathSync(state).startsWith(`${ctx.root}/`),
    "Ember dev state is local to this checkout (apps/api/.ember)",
    "apps/api/.ember is a link to another checkout: delete it so this worktree gets its own state",
  );
  note(
    existsSync(join(ctx.root, "apps/api/.dev.vars"))
      ? "apps/api/.dev.vars present"
      : "no apps/api/.dev.vars (fine unless local dev needs secrets)",
  );
  if (ports) {
    for (const s of ["api", "web"] as const) {
      const free = await portFree(ports[s]);
      check(
        free || running,
        `port ${ports[s]} (${s}) ${free ? "free" : "in use by this checkout's dev"}`,
        "taken by another process: `bun run worktree:list`",
      );
    }
  }
  note(running ? `dev running (pid ${sessions.map((d) => d.runner.pid).join(", ")})` : "dev not running");
  const orphans = Object.keys(reg.worktrees).filter((p) => !existsSync(p));
  if (orphans.length)
    note(
      `${orphans.length} registry entr${orphans.length === 1 ? "y" : "ies"} for deleted worktrees: \`bun run worktree:reap\``,
    );
  if (failed) process.exitCode = 1;
}

// ── entry ────────────────────────────────────────────────────────────────────

const USAGE = `Usage: bun scripts/worktree.ts <command> [options]

From any checkout:
  create <name>   New branch + worktree, then setup
                  --from <ref>  --branch <name>  --into <dir>  --path <dir>  --no-setup  --no-install
  list            Every worktree with its ports and dev state
  remove <name>   Stop its dev, remove the worktree, release its ports  (--force  --delete-branch)
  reap            Stop dev processes of deleted worktrees and release their ports

Inside a checkout:
  setup           Copy .worktreeinclude files, bun install, reserve ports, ember codegen  (--no-install)
  dev             ember dev + Vite on this checkout's ports  (--only api|web)
  doctor          Check isolation, ports and generated files
  cleanup         Stop this checkout's dev processes`;

const [command, ...rest] = process.argv.slice(2);
const { positional, flags } = parseArgs(rest, new Set(["force", "delete-branch", "no-setup", "no-install"]));
const str = (k: string) => {
  const v = flags.get(k);
  return typeof v === "string" && v !== "" ? v : undefined;
};

try {
  switch (command) {
    case "create": {
      const from = str("from");
      const branch = str("branch");
      const into = str("into");
      const path = str("path");
      await create(positional[0], {
        ...(from ? { from } : {}),
        ...(branch ? { branch } : {}),
        ...(into ? { into } : {}),
        ...(path ? { path } : {}),
        setup: !flags.has("no-setup"),
        install: !flags.has("no-install"),
      });
      break;
    }
    case "setup":
      await setup({ install: !flags.has("no-install") });
      break;
    case "dev": {
      const only = str("only");
      if (only !== undefined && only !== "api" && only !== "web") fail("--only takes api or web");
      await dev(only as Service | undefined);
      break;
    }
    case "list":
      list();
      break;
    case "remove":
      await remove(positional[0], { force: flags.has("force"), deleteBranch: flags.has("delete-branch") });
      break;
    case "reap":
      await reap();
      break;
    case "doctor":
      await doctor();
      break;
    case "cleanup":
      await cleanup();
      break;
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      break;
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
} catch (e) {
  console.error(e instanceof WorktreeError ? e.message : e);
  process.exitCode = 1;
}
