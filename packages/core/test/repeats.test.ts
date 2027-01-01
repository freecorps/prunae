import { describe, expect, it } from "vitest";
import { comparableFunctions, newFunctions, parseUnifiedDiff, RepeatFinder } from "../src/index.ts";

const MAP_LIMITED = `async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await work(items[index] as T, index);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
`;
const LIMITED = `// Comment words do not count: worker index.
export async function limited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const at = next++;
      out[at] = await work(items[at] as T);
    }
  }));
  return out;
}
`;
const OTHER = `export function renderTitle(finding: Finding, repository: string) {
  const severity = labels[finding.severity];
  const title = finding.title.trim();
  const link = buildLink(repository, finding.path, finding.line);
  return [severity, title, link].filter(Boolean).join(" ");
}
`;
const added = (path: string, source: string) => {
  const lines = source.trimEnd().split("\n");
  return parseUnifiedDiff([`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map(l => `+${l}`), ""].join("\n"))[0]!;
};

describe("repeated functions", () => {
  it("finds the function that already does the job, among others", () => {
    const fresh = newFunctions(LIMITED, added("src/local.ts", LIMITED));
    expect(fresh.map(f => [f.name, f.line])).toEqual([["limited", 2]]);
    const finder = new RepeatFinder(fresh);
    finder.add(LIMITED, "src/local.ts");
    finder.add(OTHER, "src/title.ts");
    finder.add(OTHER + MAP_LIMITED, "src/critique.ts");
    finder.add(MAP_LIMITED, "src/critique.test.ts");
    const found = finder.candidates();
    expect(found).toMatchObject([{ added: { name: "limited" }, existing: { name: "mapLimited", path: "src/critique.ts", line: 7, endLine: 18 } }]);
    expect(found[0]!.score).toBeGreaterThan(0.6);
  });

  it("leaves alone a function that calls the other", () => {
    const wrapper = LIMITED.replace("  return out;", "  await mapLimited(items, limit, work);\n  return out;");
    const finder = new RepeatFinder(newFunctions(wrapper, added("src/local.ts", wrapper)));
    finder.add(MAP_LIMITED, "src/critique.ts");
    expect(finder.candidates()).toEqual([]);
  });

  it.each([
    ["has the same name", "limited"],
    ["is named like a variable of the added one", "next"],
  ])("compares an existing function that %s", (_, name) => {
    // The name is all that matters here: neither function calls the other, so the pair must not be skipped.
    const existing = MAP_LIMITED.replace("function mapLimited", `function ${name}`);
    expect(comparableFunctions(existing, "src/critique.ts").map(f => f.name)).toEqual([name]);
    const finder = new RepeatFinder(newFunctions(LIMITED, added("src/local.ts", LIMITED)));
    finder.add(existing, "src/critique.ts");
    expect(finder.candidates()).toMatchObject([{ added: { name: "limited" }, existing: { name, path: "src/critique.ts" } }]);
  });

  it("takes a function as new when the diff kept a shared brace, not when it was only edited", () => {
    const lines = LIMITED.trimEnd().split("\n");
    const diff = (kept: (line: string, at: number) => boolean) => parseUnifiedDiff(["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts",
      `@@ -1,${lines.filter(kept).length} +1,${lines.length} @@`, ...lines.map((l, i) => (kept(l, i) ? " " : "+") + l), ""].join("\n"))[0]!;
    expect(newFunctions(LIMITED, diff((_, i) => i === lines.length - 1))).toHaveLength(1);
    expect(newFunctions(LIMITED, diff((_, i) => i !== 4))).toEqual([]);
    expect(newFunctions(LIMITED, diff((_, i) => i === 1))).toEqual([]);
  });

  it("skips what is too short, methods, tests and unknown languages", () => {
    const names = (source: string, path: string) => comparableFunctions(source, path).map(f => f.name);
    expect(names("function id(x: number) {\n  return x;\n}\n", "a.ts")).toEqual([]);
    expect(names(`class Pool {\n  ${MAP_LIMITED.replace("async function ", "async ")}}\n`, "a.ts")).toEqual([]);
    expect(names(MAP_LIMITED, "a.test.ts")).toEqual([]);
    expect(names(MAP_LIMITED, "a.rb")).toEqual([]);
    expect(names(MAP_LIMITED, "a.ts")).toEqual(["mapLimited"]);
  });
});
