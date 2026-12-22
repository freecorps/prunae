import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { expect, it } from "vitest";
import { recentHistory } from "../src/chat/history.ts";
import { executeChatLookups } from "../src/chat/tools.ts";
import { changedLinesOf } from "../src/context/contextPack.ts";

// Use operation counts instead of elapsed time so the budgets also work under workerd.
function hunks(body: string, oldCount: number, newCount: number) {
  return parseUnifiedDiff(`diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,${oldCount} +1,${newCount} @@\n${body}`)[0]!.hunks;
}

it("anchors a 10,000-line deletion with a linear number of line reads", () => {
  const [hunk] = hunks("-gone\n".repeat(10_000) + " kept", 10_001, 1);
  const lines = hunk!.lines;
  expect(lines).toHaveLength(10_001);
  let reads = 0;
  hunk!.lines = new Proxy(lines, {
    get(target, key) {
      if (typeof key === "string" && key !== "length" && ++reads > 2 * lines.length) throw new Error("line read budget exceeded");
      return Reflect.get(target, key);
    },
  });
  expect(changedLinesOf([hunk!], "new")).toEqual([1]);
});

it("anchors trailing removals within their hunk and preserves old coordinates", () => {
  const mixed = hunks(" first\n-removed\n+added\n last\n-gone", 4, 3);
  expect(changedLinesOf(mixed, "new")).toEqual([2, 3]);
  expect(changedLinesOf(mixed, "old")).toEqual([2, 4]);
  expect(changedLinesOf(hunks("-gone", 1, 0), "new")).toEqual([]);
});

function message(i: number) {
  return { _id: String(i).padStart(6, "0"), createdAt: i, role: i % 2 ? "user" : "assistant", status: "done", text: "ok" };
}

it("reads just one small page from a 100,000-message conversation", () => {
  let reads = 0;
  const answer = message(100_000);
  const { trigger, history } = recentHistory(answer, 10, (before, size) => {
    reads += size;
    return Array.from({ length: size }, (_, i) => message((before === null ? answer.createdAt : before - 1) - i));
  });
  expect(reads).toBeLessThanOrEqual(16);
  expect(trigger).toEqual(message(99_999));
  expect(history.map(m => m.createdAt)).toEqual(Array.from({ length: 10 }, (_, i) => 99_989 + i));
});

it("bounds repeated reads of an unsplittable timestamp without guessing the question", () => {
  let reads = 0;
  const read = (_before: number | null, size: number) => {
    reads += size;
    expect(reads).toBeLessThanOrEqual(1024);
    return Array.from({ length: size }, (_, i) => ({ ...message(i), createdAt: 1 }));
  };
  expect(recentHistory(message(4), 10, read)).toEqual({ trigger: null, history: [] });
  reads = 0;
  expect(recentHistory(message(4), 10, read, message(3))).toEqual({ trigger: message(3), history: [] });
});

it("uses a complete tie group but never rereads a smaller prefix of an unresolved group", () => {
  // With a limit of 10 the last expanding read fits 448 rows, leaving 142 in the budget.
  for (const count of [447, 448]) {
    const rows = Array.from({ length: count }, (_, i) => ({ ...message(i), role: "user", createdAt: 1 }));
    let previousSize = 0;
    const { trigger } = recentHistory(message(500), 10, (before, size) => {
      expect(before).toBeNull();
      expect(size).toBeGreaterThan(previousSize);
      previousSize = size;
      return rows.slice(0, size);
    });
    expect(trigger).toEqual(count === 447 ? rows[446] : null);
  }
});

it("keeps ID order across page ties and skips incomplete or empty answers", () => {
  const answer = message(40);
  const tied = Array.from({ length: 25 }, (_, i) => ({ ...message(i), createdAt: 25 }));
  const rows = [answer, { ...message(38), text: " " }, { ...message(36), status: "error" }, ...tied];
  const { trigger, history } = recentHistory(answer, 3, (before, size) =>
    rows.filter(m => before === null || m.createdAt < before).slice(0, size),
  );
  expect(trigger).toEqual(tied[23]);
  expect(history).toEqual([tied[21], tied[22], tied[24]]);
});

it("starts independent lookups before the file read resolves, preserving order and the call cap", async () => {
  const started: string[] = [];
  let release!: () => void;
  const blocker = new Promise<void>(resolve => { release = resolve; });
  const names = ["read_file", "list_files", "get_pr_diff", "list_files"];
  const pending = executeChatLookups(names.map((name, i) => ({ id: String(i), name, arguments: '{"path":"a"}' })), {
    lookup: {
      headSha: "head",
      source: {
        async getFile(_, path) {
          started.push("file");
          await blocker;
          return { kind: "text", path, text: "ok", size: 2 };
        },
        async getTree(sha) {
          started.push("tree");
          return { sha, files: [], truncated: false };
        },
      },
    },
    async loadDiff() {
      started.push("diff");
      return "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-old\n+new";
    },
    findings: [],
    maxCalls: 3,
  });
  const concurrent = started.slice();
  release();
  const results = await pending;
  expect(concurrent.sort()).toEqual(["diff", "file", "tree"]);
  expect(results.map(r => r.toolCallId)).toEqual(["0", "1", "2", "3"]);
  expect(results.map(r => r.isError)).toEqual([false, false, false, true]);
});

it("matches the linked question and excludes ambiguous same-timestamp turns", () => {
  const question = message(11);
  const answer = { ...message(12), createdAt: 11 };
  const other = { ...message(13), createdAt: 11 };
  const rows = [other, answer, question, message(10)];
  const result = recentHistory(answer, 10, (before, size) =>
    rows.filter(m => before === null || m.createdAt < before).slice(0, size), question);
  expect(result.trigger).toBe(question);
  expect(result.history).toEqual([message(10)]);
});
