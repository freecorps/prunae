import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import {
  findWorktree,
  isInside,
  MAX_SLOT,
  parseArgs,
  parseIncludeList,
  parseRegistry,
  parseWorktreeList,
  pathKey,
  pickSlot,
  portsForSlot,
  processTree,
  worktreeDirName,
} from "../core.ts";

describe("processTree", () => {
  const p = (pid: number, parent: number, started: number) => ({ pid, parent, started: String(started) });
  const pids = (all: ReturnType<typeof p>[], pid: number, started: string) => processTree(all, { pid, started }).map((q) => q.pid);

  it("follows children, also of a parent that died, and nobody else's", () => {
    const all = [p(1, 0, 10), p(10, 1, 100), p(11, 10, 110), p(12, 11, 120), p(20, 1, 100)];
    expect(pids(all, 10, "100")).toEqual([10, 11, 12]);
    expect(pids(all.filter((q) => q.pid !== 10), 10, "100")).toEqual([11, 12]);
  });

  it("is not fooled by a reused pid", () => {
    // 10 died and its pid went to a process started at 500: 11 is ours, 30 is not.
    const all = [p(10, 1, 500), p(11, 10, 110), p(30, 10, 510)];
    expect(pids(all, 10, "100")).toEqual([11]);
    // 9 is older than the process recorded as its parent.
    expect(pids([p(10, 1, 100), p(9, 10, 50)], 10, "100")).toEqual([10]);
    expect(pids(all, 10, "")).toEqual([]);
  });
});

describe("portsForSlot", () => {
  it("keeps the main checkout on the project's historical ports", () => {
    expect(portsForSlot(0)).toEqual({ web: 5185, api: 8787 });
  });

  it("gives every worktree slot its own pair, clear of ember's dashboard port", () => {
    expect(portsForSlot(1)).toEqual({ web: 5186, api: 8801 });
    expect(portsForSlot(MAX_SLOT)).toEqual({ web: 5384, api: 8999 });
    const seen = new Set<number>();
    for (let slot = 0; slot <= MAX_SLOT; slot += 1) {
      const { web, api } = portsForSlot(slot);
      expect(seen.has(web) || seen.has(api)).toBe(false);
      expect(api).not.toBe(8788);
      seen.add(web).add(api);
    }
  });

  it("rejects slots outside the range", () => {
    expect(() => portsForSlot(-1)).toThrow(RangeError);
    expect(() => portsForSlot(MAX_SLOT + 1)).toThrow(RangeError);
    expect(() => portsForSlot(1.5)).toThrow(RangeError);
  });
});

describe("pickSlot", () => {
  it("takes the lowest slot nobody holds and whose ports are free", async () => {
    const busy = new Set([portsForSlot(2).web]);
    const slot = await pickSlot(new Set([1]), async (p) => !busy.has(p.web) && !busy.has(p.api));
    expect(slot).toBe(3);
  });

  it("never hands out the main checkout's slot", async () => {
    expect(await pickSlot(new Set(), async () => true)).toBe(1);
  });

  it("fails when every slot is taken", async () => {
    await expect(pickSlot(new Set(), async () => false)).rejects.toThrow(/worktree:list/);
  });
});

describe("parseRegistry", () => {
  it("returns an empty registry for missing or corrupt files", () => {
    expect(parseRegistry(null).worktrees).toEqual({});
    expect(parseRegistry("{not json").worktrees).toEqual({});
    expect(parseRegistry("[]").worktrees).toEqual({});
  });

  it("keeps valid entries and drops malformed ones", () => {
    const reg = parseRegistry(
      JSON.stringify({
        version: 1,
        worktrees: {
          "/a": {
            slot: 1,
            sessions: [
              { runner: { pid: 10, started: "x" }, api: { pid: 11, started: "y" }, web: { pid: "no" } },
              { runner: { pid: 20, started: "w" }, web: { pid: 21, started: "v" } },
              { api: { pid: 30, started: "u" } },
            ],
          },
          "/b": { slot: 999 },
          "/c": { slot: "1" },
          "/d": { slot: 2, sessions: "nope" },
        },
      }),
    );
    expect(reg.worktrees).toEqual({
      "/a": {
        slot: 1,
        sessions: [
          { runner: { pid: 10, started: "x" }, api: { pid: 11, started: "y" } },
          { runner: { pid: 20, started: "w" }, web: { pid: 21, started: "v" } },
        ],
      },
      "/d": { slot: 2 },
    });
  });
});

describe("parseWorktreeList", () => {
  const porcelain = [
    "worktree /repo",
    "HEAD aaaaaaaa",
    "branch refs/heads/main",
    "",
    "worktree /wt/feat-x",
    "HEAD bbbbbbbb",
    "branch refs/heads/feat/x",
    "",
    "worktree /wt/detached",
    "HEAD cccccccc",
    "detached",
    "prunable gitdir file points to non-existent location",
    "",
  ].join("\n");

  it("reads paths, branches and detached or missing worktrees", () => {
    expect(parseWorktreeList(porcelain)).toEqual([
      { path: "/repo", head: "aaaaaaaa", branch: "main", bare: false, prunable: false },
      { path: "/wt/feat-x", head: "bbbbbbbb", branch: "feat/x", bare: false, prunable: false },
      { path: "/wt/detached", head: "cccccccc", branch: null, bare: false, prunable: true },
    ]);
  });

  it("finds a worktree by path, branch or directory name", () => {
    const list = parseWorktreeList(porcelain);
    const id = (p: string) => p;
    expect(findWorktree(list, "/wt/feat-x", id)?.branch).toBe("feat/x");
    expect(findWorktree(list, "feat/x", id)?.path).toBe("/wt/feat-x");
    expect(findWorktree(list, "feat-x", id)?.path).toBe("/wt/feat-x");
    expect(findWorktree(list, "nope", id)).toBeNull();
  });

  it("finds a full path however Windows spells it", () => {
    const list = parseWorktreeList("worktree C:/Users/Ana/wt/feat-x\nbranch refs/heads/feat/x\n");
    const windows = (p: string) => pathKey(p, win32);
    for (const path of ["C:\\Users\\Ana\\wt\\feat-x", "c:/users/ana/WT/feat-x/", "C:/Users/Ana/wt/feat-x"]) {
      expect(findWorktree(list, path, windows)?.branch, path).toBe("feat/x");
    }
    expect(findWorktree(list, "C:\\Users\\Ana\\wt\\feat", windows)).toBeNull();
    expect(pathKey("/wt/X", posix)).not.toBe(pathKey("/wt/x", posix));
  });

  it("refuses an ambiguous name", () => {
    const list = parseWorktreeList("worktree /a/x\nbranch refs/heads/y\n\nworktree /b/y\nbranch refs/heads/z\n");
    expect(() => findWorktree(list, "y", (p) => p)).toThrow(/matches 2 worktrees/);
  });
});

describe("isInside", () => {
  it("tells a checkout's own folder from a link to another one", () => {
    expect(isInside("C:\\wt\\a", "C:\\wt\\a\\apps\\api\\.ember", win32)).toBe(true);
    expect(isInside("C:\\wt\\a", "c:\\WT\\A\\apps", win32)).toBe(true);
    expect(isInside("/wt/a", "/wt/a/..state", posix)).toBe(true);
    for (const other of ["C:\\wt\\b\\apps\\api\\.ember", "C:\\wt\\a2\\.ember", "C:\\wt", "D:\\wt\\a\\.ember"]) {
      expect(isInside("C:\\wt\\a", other, win32), other).toBe(false);
    }
    expect(isInside("/wt/a", "/wt/a2/.ember", posix)).toBe(false);
  });
});

describe("worktreeDirName", () => {
  it("flattens branch separators", () => {
    expect(worktreeDirName("feat/review-cache")).toBe("feat-review-cache");
  });

  it("rejects names that could escape or are not valid branches", () => {
    for (const bad of ["../x", "a/../b", "-x", "a b", "x/", "x.lock", ""]) {
      expect(() => worktreeDirName(bad)).toThrow(/invalid worktree name/);
    }
  });
});

describe("parseIncludeList", () => {
  it("keeps relative entries and drops comments, absolute paths and parent segments", () => {
    const text = "# comment\napps/api/.dev.vars\n\n/etc/passwd\nC:\\x\n../secret\na/../../b\n  .env  \r\n";
    expect(parseIncludeList(text)).toEqual(["apps/api/.dev.vars", ".env"]);
  });
});

describe("parseArgs", () => {
  it("supports --flag, --key value and --key=value", () => {
    const { positional, flags } = parseArgs(
      ["name", "--from", "main", "--force", "x", "--into=../wt", "--no-setup"],
      new Set(["force", "no-setup"]),
    );
    expect(positional).toEqual(["name", "x"]);
    expect(flags).toEqual(
      new Map<string, string | true>([
        ["from", "main"],
        ["force", true],
        ["into", "../wt"],
        ["no-setup", true],
      ]),
    );
  });
});
