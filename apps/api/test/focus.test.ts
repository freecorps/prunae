import { parseUnifiedDiff, formatHunk, presetValues } from "@freecorps/prunae-core";
import { expect, it } from "vitest";
import {
  DEFAULT_GENERATION_SETTINGS,
  autoPassesPerPart,
  focusQuestions,
  inputDigest,
  missingPaths,
  planPartPasses,
  reorderDiff,
  resolveGenerationSettings,
  selectConcernPasses,
  type GenerationSettings,
} from "../src/review/focus.ts";
import { PART_SYSTEM_PROMPT, PASS_CHECKLISTS, buildPassUserMessage, passMessage, lookupFollowUp, renderPriorFindings } from "../src/review/prompts.ts";

it("focuses on changed contracts and exits and ignores context and comments", () => {
  expect(focusQuestions(" 1 1  return a;\n   2 +// throw error")).toEqual([]);
  expect(focusQuestions("   2 +export function open() {\n   3 +if (!ready) return;")).toHaveLength(2);
  expect(missingPaths("The file `src/foo.ts` does not exist.")).toEqual(["src/foo.ts"]);
  expect(missingPaths("src/foo.ts is missing a guard")).toEqual([]);
  expect(missingPaths("./build/Dockerfile was not found.")).toEqual(["build/Dockerfile"]);
  expect(missingPaths("src//foo.ts is missing.")).toEqual([]);
  expect(missingPaths("../src/foo.ts is missing.")).toEqual([]);
  expect(focusQuestions("   2 +const state = status")).toEqual([]);
  const [file] = parseUnifiedDiff("diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -99 +99 @@\n-return old;\n+export function run() {}\n");
  expect(focusQuestions(formatHunk(file!.hunks[0]!))).toHaveLength(2);
});
it("requires a complete path before using absence as evidence", () => {
  expect(missingPaths("The file `my dir/foo.ts` is missing.")).toEqual([]);
  expect(missingPaths("The file 'my src/foo.ts' is absent.")).toEqual([]);
  expect(missingPaths("The option read/write is missing.")).toEqual([]);
  expect(missingPaths("The file `build/Dockerfile` is absent.")).toEqual(["build/Dockerfile"]);
  expect(missingPaths("src/router.ts does not exist.")).toEqual(["src/router.ts"]);
});

it("corroborates root filenames and explicit extensionless paths without matching ordinary identifiers", () => {
  expect(missingPaths("AuthService.ts does not exist. Dockerfile was not found.")).toEqual(["AuthService.ts", "Dockerfile"]);
  expect(missingPaths("The file src/config is absent.")).toEqual(["src/config"]);
  expect(missingPaths("The path `./config` is missing.")).toEqual(["config"]);
  expect(missingPaths("The file .env is missing.")).toEqual([".env"]);
  expect(missingPaths("The file v1.2/config is missing. ./build/Dockerfile does not exist.")).toEqual(["v1.2/config", "build/Dockerfile"]);
  expect(missingPaths("See ./build/Dockerfile. It does not exist.")).toEqual([]);
  expect(missingPaths("The property `user.name` is missing.")).toEqual([]);
  expect(missingPaths("The symbol status is absent.")).toEqual([]);
  expect(missingPaths("The file src/../config is missing.")).toEqual([]);
});

it("invalidates reuse on any change to context, policy or indentation", async () => {
  const digest = (ctx: string, model = "v1", diff = "+ a") => inputDigest(diff, ctx, [model]);
  const key = await digest("test");
  expect(await digest("new caller")).not.toBe(key);
  expect(await digest("test", "v2")).not.toBe(key);
  expect(await digest("test", "v1", "+a")).not.toBe(key);
});

// ---------------------------------------------------------------------------------------------------------------
// Generation passes
// ---------------------------------------------------------------------------------------------------------------

const settings = (over: Partial<GenerationSettings> = {}): GenerationSettings => ({ ...DEFAULT_GENERATION_SETTINGS, ...over });

const TS_DIFF = [
  "### src/queue.ts (modified, +3 -1)",
  "@@ -10,3 +10,4 @@ export async function drain() {",
  "10 10   const items = await load();",
  "11    -  for (const item of items) send(item);",
  "   11 +  for (const item of items.slice(0, limit)) {",
  "   12 +    await retry(() => send(item));",
  "   13 +  }",
].join("\n");

it("auto-selects logic first, ranks the other concerns by signals and caps them by level", () => {
  const passes = selectConcernPasses(["src/queue.ts"], TS_DIFF, "auto", 4);
  expect(passes[0]).toBe("logic");
  expect(passes).toContain("state");
  expect(passes).toContain("edges");
  expect(passes).not.toContain("ui");
  expect(passes.length).toBeLessThanOrEqual(4);
  expect(selectConcernPasses(["src/queue.ts"], TS_DIFF, "auto", 2)).toHaveLength(2);
});

it("puts ui first after logic for components, and claims for docs and tests", () => {
  const tsx = "### src/List.tsx (modified, +1 -0)\n@@ -1 +1,2 @@\n 1 1 export function List() {\n   2 +  useEffect(() => load(), []);";
  expect(selectConcernPasses(["src/List.tsx"], tsx, "auto", 4).slice(0, 2)).toEqual(["logic", "ui"]);
  const docs = "### docs/limits.md (modified, +1 -0)\n@@ -1 +1,2 @@\n 1 1 # Limits\n   2 +Requests are capped at 200 per minute.";
  expect(selectConcernPasses(["docs/limits.md"], docs, "auto", 4)[0]).toBe("claims");
  const test = "### src/a.test.ts (modified, +1 -0)\n@@ -1 +1,2 @@\n 1 1 it('x', () => {\n   2 +  expect(run()).toBeTruthy();";
  expect(selectConcernPasses(["src/a.test.ts"], test, "auto", 4).slice(0, 2)).toEqual(["logic", "claims"]);
});

it("runs an explicit pass list as given", () => {
  expect(selectConcernPasses(["src/List.tsx"], TS_DIFF, ["edges", "state", "edges"], 4)).toEqual(["edges", "state"]);
});

it("plans samples, the intent pass only with a description and the fix-regression pass only with earlier findings", () => {
  const base = { files: ["src/queue.ts"], diff: TS_DIFF, description: "", hasPriorFindings: false, totalParts: 1 };
  const one = planPartPasses(base, settings({ concernPasses: ["logic", "state"] }));
  expect(one).toEqual([{ kind: "logic", sample: 0 }, { kind: "state", sample: 0 }]);
  const all = planPartPasses({ ...base, description: "Caps each drain at `limit` items.", hasPriorFindings: true }, settings({ concernPasses: ["logic"], samples: 2 }));
  expect(all).toEqual([
    { kind: "logic", sample: 0 },
    { kind: "logic", sample: 1 },
    { kind: "intent", sample: 0 },
    { kind: "fix_regression", sample: 0 },
  ]);
  const off = planPartPasses({ ...base, description: "x", hasPriorFindings: true }, settings({ concernPasses: ["logic"], intentPass: false, fixRegressionPass: false }));
  expect(off).toEqual([{ kind: "logic", sample: 0 }]);
});

it("spreads the pull request's pass budget over its parts", () => {
  const budget = { maxAutoPasses: 4, passBudget: 10 };
  expect(autoPassesPerPart(budget, 1)).toBe(4);
  expect(autoPassesPerPart(budget, 3)).toBe(3);
  expect(autoPassesPerPart(budget, 6)).toBe(1);
  expect(autoPassesPerPart(budget, 40)).toBe(1);
  const wide = planPartPasses({ files: ["src/queue.ts"], diff: TS_DIFF, description: "", hasPriorFindings: false, totalParts: 8 }, settings());
  expect(wide).toEqual([{ kind: "logic", sample: 0 }]);
  // Large multi-part PRs also drop per-part intent and fix_regression passes under auto so they do not multiply across slices.
  const wideWithExtras = planPartPasses({ files: ["src/queue.ts"], diff: TS_DIFF, description: "Caps drain.", hasPriorFindings: true, totalParts: 4 }, settings());
  expect(wideWithExtras).toEqual([{ kind: "logic", sample: 0 }]);
  const mediumWithExtras = planPartPasses({ files: ["src/queue.ts"], diff: TS_DIFF, description: "Caps drain.", hasPriorFindings: true, totalParts: 3 }, settings());
  expect(mediumWithExtras.map((p) => p.kind)).toContain("intent");
  expect(mediumWithExtras.map((p) => p.kind)).toContain("fix_regression");
  // Samples spend the same budget: one part with 3 passes and 3 samples fits 3 × 3 = 9 ≤ 10; five parts get 2 calls each.
  const sampled = (totalParts: number) =>
    planPartPasses({ files: ["src/queue.ts"], diff: TS_DIFF, description: "", hasPriorFindings: false, totalParts }, settings({ maxAutoPasses: 3, passBudget: 10, samples: 3 }));
  expect(sampled(1)).toHaveLength(9);
  expect(sampled(5)).toEqual([
    { kind: "logic", sample: 0 },
    { kind: expect.any(String), sample: 0 },
  ]);
  expect(sampled(10)).toEqual([{ kind: "logic", sample: 0 }]);
});

it("resolves generation knobs from the profile, with overrides and bounds", () => {
  const quiet = resolveGenerationSettings(presetValues("quiet"));
  expect(quiet).toMatchObject({ concernPasses: "auto", maxAutoPasses: 1, passBudget: 3, lookupRounds: 1, samples: 1, intentPass: false, fixRegressionPass: true });
  const thorough = resolveGenerationSettings(presetValues("thorough"));
  expect(thorough).toMatchObject({ maxAutoPasses: 4, passBudget: 12, lookupRounds: 2, intentPass: true });
  const listed = resolveGenerationSettings({ ...presetValues("balanced"), "generation.concern_passes": ["state", "ui"] }, { lookupRounds: 9, samples: 0 });
  expect(listed).toMatchObject({ concernPasses: ["state", "ui"], lookupRounds: 4, samples: 1 });
});

it("reorders files and hunks for extra samples without touching their lines", () => {
  const diff = [
    "### a.ts (modified, +1 -0)\n@@ -1 +1,2 @@\n 1 1 a\n   2 +a2\n@@ -9 +10,2 @@\n 9 10 b\n   11 +b2\n",
    "### c.ts (modified, +1 -0)\n@@ -1 +1,2 @@\n 1 1 c\n   2 +c2\n",
  ].join("");
  expect(reorderDiff(diff, 0)).toBe(diff);
  const reversed = reorderDiff(diff, 1);
  expect(reversed.startsWith("### c.ts")).toBe(true);
  expect(reversed.indexOf("@@ -9 +10,2 @@")).toBeLessThan(reversed.indexOf("@@ -1 +1,2 @@\n 1 1 a"));
  for (const sample of [1, 2, 3]) {
    const out = reorderDiff(diff, sample);
    expect(out.split("\n").sort()).toEqual(diff.split("\n").sort());
    expect(reorderDiff(diff, sample)).toBe(out);
  }
});

it("keeps the PR description out of bug passes and gives each pass its own checklist last", () => {
  const input = {
    pr: { owner: "acme", repo: "app", number: 3, title: "Cap drains", author: "dev", description: "This is safe and fully tested.", baseSha: "b".repeat(40), headSha: "h".repeat(40) },
    partIndex: 0,
    totalParts: 1,
    files: ["src/queue.ts"],
    diff: TS_DIFF,
    context: "",
    priorFindings: "[1] src/queue.ts:11 (high, posted) Drain sends every item twice",
  };
  const state = buildPassUserMessage(input, "state", { lookupRounds: 2 });
  expect(state).not.toContain("fully tested");
  expect(state).not.toContain("Cap drains");
  expect(state).not.toContain("earlier_findings");
  expect(state).toContain(PASS_CHECKLISTS.state.title);
  expect(state).toContain("up to 2 rounds");
  const logic = buildPassUserMessage(input, "logic");
  // Every pass shares the same prefix (part material), so providers can cache it.
  const shared = state.slice(0, state.indexOf("Focus of this call"));
  expect(logic.startsWith(shared)).toBe(true);
  for (const kind of ["logic", "state", "intent", "fix_regression"] as const) {
    const first = passMessage(input, kind);
    expect(first.content.slice(0, first.cachePrefixChars)).toBe(shared.trimEnd());
  }
  const intent = buildPassUserMessage(input, "intent");
  expect(intent).toContain("This is safe and fully tested.");
  expect(intent).toContain("Title: Cap drains");
  expect(buildPassUserMessage(input, "fix_regression")).toContain("<earlier_findings>\n[1] src/queue.ts:11");
  expect(PART_SYSTEM_PROMPT).not.toMatch(/Below 0\.5, leave the finding out/);
  expect(lookupFollowUp(1)).toMatch(/1 round left/);
  expect(lookupFollowUp(0)).toMatch(/No further lookups/);
});

it("renders earlier findings with their replies, bounded", () => {
  const thread = { path: "src/a.ts", line: 4, severity: "high", title: "Totals skip tax", body: "computeTotal drops tax.", status: "posted", verification: "still_open", replies: [{ role: "user", author: "dev", text: "Fixed in abc." }, { role: "assistant", text: "Still missing on the refund path." }] };
  const out = renderPriorFindings([thread]);
  expect(out).toContain("[1] src/a.ts:4 (high, posted, fix check: still_open) Totals skip tax");
  expect(out).toContain("dev: Fixed in abc.");
  expect(out).toContain("Prunae: Still missing on the refund path.");
  expect(renderPriorFindings([thread, thread, thread], 300)).toMatch(/older findings? omitted for size/);
  expect(renderPriorFindings([])).toBe("");
});
