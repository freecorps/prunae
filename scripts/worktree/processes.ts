/**
 * Finds and stops the processes `bun run dev` started. macOS and Linux: `ps` and process groups. Windows has neither, so
 * there a service is its process tree, read from `Win32_Process`.
 */
import { spawnSync } from "node:child_process";

import { processTree, type DevRecord, type ProcessRecord, type RunningProcess } from "./core.ts";

const WINDOWS = process.platform === "win32";

/** One line per process: pid, parent pid, start time (Unix ms). */
const WINDOWS_LISTING =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Where-Object CreationDate | " +
  'ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds())" }';

function windowsProcesses(): RunningProcess[] {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_LISTING], {
    encoding: "utf8",
    windowsHide: true,
  });
  const out = String(r.stdout ?? "")
    .split(/\r?\n/)
    .flatMap((line) => {
      const m = /^(\d+) (\d+) (\d+)$/.exec(line.trim());
      return m ? [{ pid: Number(m[1]), parent: Number(m[2]), started: m[3]! }] : [];
    });
  // Never "nothing is running" because the question failed.
  if (r.status !== 0 || out.length === 0) {
    throw new Error(`Could not list the running processes: ${r.error?.message ?? (String(r.stderr).trim() || `exit ${r.status}`)}`);
  }
  return out;
}

/** Start time: together with the pid it names one process, so a reused pid is never signalled. */
function startTime(pid: number): string | null {
  if (WINDOWS) return windowsProcesses().find((p) => p.pid === pid)?.started ?? null;
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() || null : null;
}

export function recordOf(pid: number | undefined): ProcessRecord | undefined {
  if (pid === undefined) return undefined;
  const started = startTime(pid);
  return started ? { pid, started } : undefined;
}

/**
 * The record of a service just spawned. When its leader already died, its children can still run: Windows finds them by
 * the time of the spawn (they started later), elsewhere the process group is enough.
 */
export function recordSpawned(pid: number, spawnedAt: number): ProcessRecord {
  return recordOf(pid) ?? { pid, started: WINDOWS ? String(spawnedAt) : "" };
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
export function groupAlive(p: ProcessRecord | undefined): p is ProcessRecord {
  if (p === undefined) return false;
  if (WINDOWS) return processTree(windowsProcesses(), p).length > 0;
  if (!groupHasMembers(p.pid)) return false;
  const leader = startTime(p.pid);
  return leader === null || p.started === "" || leader === p.started;
}

interface Target {
  p: ProcessRecord;
  group: boolean;
}

const targetsOf = (dev: DevRecord): Target[] =>
  [
    { p: dev.api, group: true },
    { p: dev.web, group: true },
    { p: dev.runner, group: false },
  ].filter((t): t is Target => t.p !== undefined);

/** What is left of each target, all from one listing (each one starts a PowerShell). */
function windowsPids(targets: readonly Target[]): number[][] {
  const all = windowsProcesses();
  return targets.map(({ p, group }) =>
    (group ? processTree(all, p) : all.filter((q) => q.pid === p.pid && q.started === p.started)).map((q) => q.pid),
  );
}

export function sessionAlive(d: DevRecord | undefined): boolean {
  if (!d) return false;
  if (WINDOWS) return windowsPids(targetsOf(d)).some((pids) => pids.length > 0);
  return alive(d.runner) || groupAlive(d.api) || groupAlive(d.web);
}

function signal(pid: number, sig: NodeJS.Signals, group = false): void {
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
export async function stopRecorded(dev: DevRecord): Promise<number> {
  const targets = targetsOf(dev).filter((t) => t.p.pid !== process.pid);
  if (WINDOWS) return stopWindows(targets);
  const live = (t: Target) => (t.group ? groupAlive(t.p) : alive(t.p));
  const running = targets.filter(live);
  for (const t of running) signal(t.p.pid, "SIGTERM", t.group);
  for (let waited = 0; waited < 5000 && running.some(live); waited += 100) await sleep(100);
  for (const t of running) if (live(t)) signal(t.p.pid, "SIGKILL", t.group);
  return running.length;
}

/** Windows has no SIGTERM: a signal ends a process at once. Asked again for what the tree started meanwhile. */
async function stopWindows(targets: readonly Target[]): Promise<number> {
  let left = windowsPids(targets);
  const stopped = left.filter((pids) => pids.length > 0).length;
  for (let tries = 0; tries < 10 && left.some((pids) => pids.length > 0); tries += 1) {
    for (const pid of left.flat()) signal(pid, "SIGKILL");
    await sleep(100);
    left = windowsPids(targets);
  }
  return stopped;
}
