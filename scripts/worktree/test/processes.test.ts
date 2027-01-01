import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";

import { groupAlive, recordOf, recordSpawned, sessionAlive, stopRecorded } from "../processes.ts";

// Real processes: a detached service that starts a child of its own, as `bun run dev` starts workerd.
const CHILD = "setInterval(() => {}, 1000)";
// On Windows a child ends with its parent unless it is detached; elsewhere detaching it would take it out of the group.
const OPTIONS = `{ stdio: "ignore", detached: ${process.platform === "win32"} }`;
const SERVICE = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(CHILD)}], ${OPTIONS}); console.log(c.pid); ${CHILD}`;

const pids: number[] = [];
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function service() {
  const spawnedAt = Date.now();
  const leader = spawn(process.execPath, ["-e", SERVICE], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const [line] = (await once(leader.stdout, "data")) as [Buffer];
  const child = Number(String(line).trim());
  pids.push(leader.pid!, child);
  return { leader, child, spawnedAt, record: recordOf(leader.pid)! };
}

afterEach(() => {
  for (const pid of pids.splice(0)) if (running(pid)) process.kill(pid, "SIGKILL");
});

describe("stopRecorded", () => {
  it("stops a service with the processes it started", { timeout: 30_000 }, async () => {
    const { leader, child, record } = await service();
    const session = { runner: { pid: leader.pid!, started: "another process" }, api: record };
    expect(sessionAlive(session)).toBe(true);
    expect(await stopRecorded(session)).toBe(1);
    await expect.poll(() => running(leader.pid!) || running(child)).toBe(false);
    expect(sessionAlive(session)).toBe(false);
  });

  it("still finds what a dead service left running", { timeout: 30_000 }, async () => {
    const { leader, child, record } = await service();
    leader.kill("SIGKILL");
    await once(leader, "exit");
    expect(running(child)).toBe(true);
    expect(groupAlive(record)).toBe(true);
    expect(await stopRecorded({ runner: { pid: leader.pid!, started: "gone" }, web: record })).toBe(1);
    await expect.poll(() => running(child)).toBe(false);
  });

  it("finds the children of a service that died before it was recorded", { timeout: 30_000 }, async () => {
    const { leader, child, spawnedAt } = await service();
    leader.kill("SIGKILL");
    await once(leader, "exit");
    const session = { runner: { pid: leader.pid!, started: "gone" }, api: recordSpawned(leader.pid!, spawnedAt) };
    expect(sessionAlive(session)).toBe(true);
    expect(await stopRecorded(session)).toBe(1);
    await expect.poll(() => running(child)).toBe(false);
  });

  it("leaves a process alone that only has the recorded pid", { timeout: 30_000 }, async () => {
    const { leader, child, record } = await service();
    expect(await stopRecorded({ runner: { ...record, started: "1" }, api: { ...record, started: "1" } })).toBe(0);
    expect(running(leader.pid!) && running(child)).toBe(true);
  });
});
