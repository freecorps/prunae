import { describe, expect, it } from "vitest";
import {
  absenceClaims,
  changedHeadLines,
  classifyHedging,
  CROSS_PR_SIMILARITY,
  enclosingSymbolName,
  fileLayerFromYaml,
  findDeclaration,
  findExport,
  findImport,
  findingFingerprint,
  fingerprintTokens,
  formatGateSummary,
  formatProfileLine,
  HEDGING_PHRASES,
  locateQuote,
  matchRejected,
  parseUnifiedDiff,
  refuteAbsence,
  resolveReviewProfile,
  resolveScope,
  runEvidenceGates,
  SAME_PR_SIMILARITY,
  tokenJaccard,
  touchesChange,
  type AbsenceSource,
  type GateDraft,
  type RejectedFingerprint,
} from "../src/index.ts";

// ---------------------------------------------------------------------------------------------------------------
// Fixtures (written for these tests)
// ---------------------------------------------------------------------------------------------------------------

const RUNNER = [
  'import { parseChecks } from "./yaml.ts";', // 1
  "", // 2
  "export interface CheckConfig {", // 3
  "  checks: string[];", // 4
  "}", // 5
  "", // 6
  "export function emptyConfig(): CheckConfig {", // 7
  "  return { checks: [] };", // 8
  "}", // 9
  "", // 10
  "export async function runChecks(config: CheckConfig, limit: number) {", // 11
  "  const results = [];", // 12
  "  for (const check of config.checks) {", // 13
  "    if (results.length >= limit) break;", // 14
  "    results.push(await evaluate(check));", // 15
  "  }", // 16
  "  return results;", // 17
  "}", // 18
  "", // 19
  "function evaluate(check: string) {", // 20
  "  return parseChecks(check);", // 21
  "}", // 22
].join("\n");

const PIPELINE = [
  'import { emptyConfig, runChecks } from "../checks/runner.ts";', // 1
  'import * as budget from "./budget.ts";', // 2
  "", // 3
  "export class Pipeline {", // 4
  "  async start(limit: number) {", // 5
  "    const config = emptyConfig();", // 6
  "    const deadline = budget.deadline(limit);", // 7
  "    return runChecks(config, deadline);", // 8
  "  }", // 9
  "}", // 10
].join("\n");

const INDEX = ['export * from "./checks/runner.ts";', 'export { Pipeline as ReviewPipeline } from "./review/pipeline.ts";'].join("\n");

const PACKAGE_JSON = JSON.stringify({ name: "@acme/api", dependencies: { zod: "^3.0.0" }, devDependencies: { vitest: "^4" } });

const FILES: Record<string, string> = {
  "apps/api/src/checks/runner.ts": RUNNER,
  "apps/api/src/review/pipeline.ts": PIPELINE,
  "apps/api/src/index.ts": INDEX,
  "apps/api/src/review/budget.ts": "export function deadline(limit: number) {\n  return limit * 2;\n}\n",
  "apps/api/src/checks/yaml.ts": "export const parseChecks = (s: string) => s.split(',');\n",
  "apps/api/package.json": PACKAGE_JSON,
  "package.json": JSON.stringify({ name: "acme", workspaces: ["apps/*"] }),
  "tools/report.py": "from collections import OrderedDict\n\ndef render(rows):\n    return OrderedDict(rows)\n\nclass Report:\n    def total(self):\n        return 0\n",
};

function source(files: Record<string, string> = FILES, extra: Partial<AbsenceSource> = {}): AbsenceSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    tree: Object.keys(files).sort(),
    read: async (path) => {
      reads.push(path);
      return files[path] ?? null;
    },
    reads,
    ...extra,
  };
}

/** A diff of pipeline.ts that changed lines 6-8 (lines 1-5 and 9-10 are context). */
const PIPELINE_DIFF = parseUnifiedDiff(
  [
    "diff --git a/apps/api/src/review/pipeline.ts b/apps/api/src/review/pipeline.ts",
    "--- a/apps/api/src/review/pipeline.ts",
    "+++ b/apps/api/src/review/pipeline.ts",
    "@@ -5,4 +5,4 @@ export class Pipeline {",
    "   async start(limit: number) {",
    "-    const config = {};",
    "-    const deadline = limit;",
    "-    return runChecks(config);",
    "+    const config = emptyConfig();",
    "+    const deadline = budget.deadline(limit);",
    "+    return runChecks(config, deadline);",
    "   }",
    "",
  ].join("\n"),
);

/** runner.ts with a change at lines 14-15 only. */
const RUNNER_DIFF = parseUnifiedDiff(
  [
    "diff --git a/apps/api/src/checks/runner.ts b/apps/api/src/checks/runner.ts",
    "--- a/apps/api/src/checks/runner.ts",
    "+++ b/apps/api/src/checks/runner.ts",
    "@@ -13,3 +13,4 @@ export async function runChecks(config: CheckConfig, limit: number) {",
    "   for (const check of config.checks) {",
    "+    if (results.length >= limit) break;",
    "     results.push(await evaluate(check));",
    "   }",
    "",
  ].join("\n"),
);

// ---------------------------------------------------------------------------------------------------------------
// Quote gate
// ---------------------------------------------------------------------------------------------------------------

describe("locateQuote", () => {
  it("finds an exact line and re-anchors a miscounted line number", () => {
    const hit = locateQuote(RUNNER, "    if (results.length >= limit) break;", 30);
    expect(hit).toEqual({ status: "found", location: { line: 14, endLine: 14 }, occurrences: 1 });
  });

  it("tolerates indentation, trailing spaces, CRLF and collapsed whitespace", () => {
    const crlf = RUNNER.replace(/\n/g, "\r\n");
    expect(locateQuote(crlf, "if (results.length >=   limit) break;   ", 1)).toMatchObject({ location: { line: 14 } });
    expect(locateQuote(RUNNER, "\tfor (const check of config.checks) {", 1)).toMatchObject({ location: { line: 13 } });
  });

  it("accepts diff markers and line-number gutters copied from the prompt", () => {
    expect(locateQuote(PIPELINE, "+    const config = emptyConfig();", 1)).toMatchObject({ location: { line: 6 } });
    expect(locateQuote(PIPELINE, "   7 +    const deadline = budget.deadline(limit);", 1)).toMatchObject({ location: { line: 7 } });
    expect(locateQuote(PIPELINE, "  8 | return runChecks(config, deadline);", 1)).toMatchObject({ location: { line: 8 } });
  });

  it("matches multi-line quotes, including blank lines and a … gap", () => {
    const multi = "export function emptyConfig(): CheckConfig {\n  return { checks: [] };\n}";
    expect(locateQuote(RUNNER, multi, 1)).toMatchObject({ location: { line: 7, endLine: 9 } });
    const gap = "export async function runChecks(config: CheckConfig, limit: number) {\n  …\n  return results;";
    expect(locateQuote(RUNNER, gap, 11)).toMatchObject({ location: { line: 11, endLine: 17 } });
    const fenced = "```ts\nconst results = [];\n\nfor (const check of config.checks) {\n```";
    expect(locateQuote(RUNNER, fenced, 12)).toMatchObject({ location: { line: 12, endLine: 13 } });
  });

  it("accepts a line cut short with an ellipsis and a fragment of a longer line", () => {
    expect(locateQuote(RUNNER, "export async function runChecks(config…", 1)).toMatchObject({ location: { line: 11 } });
    expect(locateQuote(RUNNER, "export async function runChecks(config...", 1)).toMatchObject({ location: { line: 11 } });
    expect(locateQuote(RUNNER, "await evaluate(check)", 1)).toMatchObject({ location: { line: 15 } });
  });

  it("picks the occurrence nearest the model's line", () => {
    const text = ["a();", "return null;", "b();", "c();", "d();", "return null;", "e();"].join("\n");
    expect(locateQuote(text, "return null;", 7)).toEqual({ status: "found", location: { line: 6, endLine: 6 }, occurrences: 2 });
    expect(locateQuote(text, "return null;", 1)).toMatchObject({ location: { line: 2 } });
  });

  it("reports code that is not in the file, and quotes too short to identify code", () => {
    expect(locateQuote(RUNNER, "const config = loadConfig(path);", 5)).toEqual({ status: "not_found" });
    // An invented continuation of a real line is not the real line, alone or at either end of a multi-line quote.
    expect(locateQuote(RUNNER, "if (results.length >= limit) return results;", 14)).toEqual({ status: "not_found" });
    expect(locateQuote(RUNNER, "for (const check of config.checks) {\n  if (results.length >= limit) return results;", 13)).toEqual({ status: "not_found" });
    expect(locateQuote(RUNNER, "const results = []; // reset per run\nfor (const check of config.checks) {", 12)).toEqual({ status: "not_found" });
    expect(locateQuote(RUNNER, "}", 5)).toEqual({ status: "unusable" });
    expect(locateQuote(RUNNER, "   \n…\n", 5)).toEqual({ status: "unusable" });
  });
});

describe("locateQuote on code that looks like a diff or a cut", () => {
  const FILE = ["import x from 'y';", "export function a(args) {", "  return b({", "    ...args,", "    n: x ?? 0,", "  });", "}", "// trailing note", "<div>", "  -1,", "</div>"].join("\n");
  const at = (quote: string) => {
    const match = locateQuote(FILE, quote, 6);
    return match.status === "found" ? match.location : match.status;
  };

  it("strips a diff marker before any code character", () => {
    expect(at("+// trailing note")).toEqual({ line: 8, endLine: 8 });
    expect(at("+// trailing note\n+<div>")).toEqual({ line: 8, endLine: 9 });
    expect(at("+<div>\n+  -1,")).toEqual({ line: 9, endLine: 10 });
    expect(at("-    ...args,\n     n: x ?? 0,")).toEqual({ line: 4, endLine: 5 });
  });

  it("reads a leading spread as written before reading it as a cut", () => {
    expect(at("    ...args,")).toEqual({ line: 4, endLine: 4 });
    expect(at("+    ...args,")).toEqual({ line: 4, endLine: 4 });
    expect(at("return b({\n...args,\nn: x ?? 0,")).toEqual({ line: 3, endLine: 5 });
    expect(at("...function a(args) {")).toEqual({ line: 2, endLine: 2 });
  });

  it("calls a fragment too short to identify code unusable, with or without a marker", () => {
    expect(at("x ?? 0")).toBe("unusable");
    expect(at("+x ?? 0")).toBe("unusable");
    for (const quote of ["  });", "+  });", "-  });", "+}\n+}"]) expect(at(quote)).toBe("unusable");
    expect(at("n: y ?? 0,")).toBe("not_found");
  });
});

describe("changedHeadLines", () => {
  it("lists added lines and where deletions happened", () => {
    expect(changedHeadLines(PIPELINE_DIFF[0]!)).toEqual([6, 7, 8]);
    const deletionOnly = parseUnifiedDiff(
      ["diff --git a/x.ts b/x.ts", "--- a/x.ts", "+++ b/x.ts", "@@ -1,4 +1,3 @@", " a", "-b", " c", " d", ""].join("\n"),
    );
    expect(changedHeadLines(deletionOnly[0]!)).toEqual([2]);
    expect(touchesChange([20], 14, 16)).toBe(false);
    expect(touchesChange([20], 14, 17)).toBe(true);
    expect(touchesChange([20], 23)).toBe(true);
    expect(touchesChange([20], 24)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Hedging gate
// ---------------------------------------------------------------------------------------------------------------

describe("classifyHedging", () => {
  const hedged = (title: string, body: string) => classifyHedging(title, body).hedged;

  it("drops requests to go and check something", () => {
    expect(hedged("Verify that emptyConfig is exported", "Please confirm the import resolves at runtime.")).toBe(true);
    expect(hedged("Double-check the retry limit", "Make sure the limit matches what the worker expects.")).toBe(true);
    expect(hedged("Confirm the cache key includes the tenant", "The key should be reviewed to confirm it is tenant-scoped.")).toBe(true);
  });

  it("drops speculation with no concrete failure", () => {
    expect(hedged("Potential race condition in token refresh", "Two refreshes could potentially overlap, which might cause issues.")).toBe(true);
    expect(hedged("Possible performance issue", "This loop may be slow for large inputs.")).toBe(true);
  });

  it("drops questions, test/doc requests and style preferences", () => {
    expect(hedged("Is this cast intentional?", "The value is cast to `any` here.")).toBe(true);
    expect(hedged("Add tests for the retry path", "There are no unit tests covering the new retry branch.")).toBe(true);
    expect(hedged("Add a comment explaining the timeout", "The constant 30000 deserves a comment.")).toBe(true);
    expect(hedged("Rename `d` to something more descriptive", "Single-letter names hurt readability.")).toBe(true);
    expect(hedged("Consider extracting this into a helper", "The block repeats logic from `buildQuery`.")).toBe(true);
  });

  it("keeps imperative titles backed by a concrete failure", () => {
    expect(hedged("Ensure the transaction is rolled back on error", "When `insertLedger` throws, the open transaction is never rolled back and the connection stays locked.")).toBe(false);
    expect(hedged("Consider validating `id` before the query", "`id` is concatenated into the SQL string, allowing SQL injection from the request path.")).toBe(false);
    expect(hedged("Check `limit` before slicing", "`limit` of 0 returns an empty page and the cursor loops forever: infinite loop in `paginate`.")).toBe(false);
  });

  it("keeps plain defect claims, even with modal words in another clause", () => {
    expect(hedged("Missing null check on user.email", "`user.email` can be undefined for OAuth users; `.toLowerCase()` then throws a TypeError in `signup`.")).toBe(false);
    expect(hedged("Off-by-one in page count", "`Math.floor(total / size)` drops the last partial page.")).toBe(false);
    // No hedge at all: nothing to drop, even without a failure keyword.
    expect(hedged("Budget deadline ignores queue delay", "`deadline` is computed from `limit` alone, so time spent queued is not subtracted.")).toBe(false);
  });

  it("reads a question in the body, and a condition is not a hedge", () => {
    expect(hedged("Lock handling in flush", "Is this lock released on every path?")).toBe(true);
    expect(classifyHedging("Lock handling in flush", "Is this lock released on every path?").phrases).toContain("question");
    expect(hedged("Ensure the lock is released", "The lock in `flush` leaks if not handled by the caller.")).toBe(false);
  });

  it("treats 'check' and 'naming' inside a claim as words, not requests", () => {
    // Noun "check that…" mid-sentence and the verb "naming" are not a request or a style preference.
    expect(classifyHedging("Route `ack` through HTTP only for the open shard", "The HTTP branch performs no check that the shard is the open one, so a call naming another shard is accepted.").phrases).toEqual([]);
    expect(hedged("Check the order of fallbacks", "Please verify the fallback order covers every case.")).toBe(true);
  });

  it("keeps imperative titles whose body states the failure in plain words", () => {
    expect(hedged("Keep Back working when nothing is selected", "With no selected row the handler is `undefined`, so pressing Back does nothing and the stack can no longer be popped. Verify the branches.")).toBe(false);
    expect(hedged("Gate retries on the open session", "The retry is sent when the session closed, without the session check that the first attempt had. Confirm the intent.")).toBe(false);
  });

  it("does not take a style comparison for a failure statement", () => {
    expect(hedged("Use map", "Use `map` rather than the for loop for readability.")).toBe(true);
    expect(hedged("Consider using map", "Consider using `map` rather than the for loop for readability.")).toBe(true);
    expect(hedged("Tests for the retry path", "Consider adding a test anyway.")).toBe(true);
  });

  it("treats a hedged failure clause as speculation", () => {
    expect(hedged("Might throw on empty input", "This may throw if the list is empty.")).toBe(true);
  });

  it("ignores the suggested-fix tail when judging the claim", () => {
    expect(hedged("Check the cache key", "The key may collide.\n\n**Suggested fix** Consider adding the tenant id, otherwise this throws.")).toBe(true);
  });

  it("reads Portuguese", () => {
    expect(hedged("Verifique se o campo é validado", "Talvez seja necessário validar o campo antes de salvar.")).toBe(true);
    expect(hedged("Considere adicionar testes", "Sugiro adicionar testes para o fluxo de reembolso.")).toBe(true);
    expect(hedged("Falta await em salvarPedido", "Sem `await`, a função retorna antes de gravar e o erro é perdido.")).toBe(false);
    expect(hedged("Garanta que o lock seja liberado", "Quando `gravar` lança exceção, o lock nunca é liberado e a fila trava.")).toBe(false);
  });

  it("keeps the phrase list as data with both languages", () => {
    expect(HEDGING_PHRASES.some((p) => p.lang === "pt")).toBe(true);
    expect(new Set(HEDGING_PHRASES.map((p) => p.id)).size).toBe(HEDGING_PHRASES.length);
    expect(classifyHedging("Verify the header", "Confirm it is set.").phrases).toContain("verify");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Absence claims
// ---------------------------------------------------------------------------------------------------------------

describe("absenceClaims", () => {
  it("reads identifier, export, import and module claims", () => {
    expect(absenceClaims("`emptyConfig` does not exist, so the call on line 6 fails at runtime.")).toEqual([{ kind: "symbol", name: "emptyConfig" }]);
    expect(absenceClaims("emptyConfig is not exported from `apps/api/src/checks/runner.ts`.")).toEqual([
      { kind: "export", name: "emptyConfig", scope: "apps/api/src/checks/runner.ts" },
    ]);
    expect(absenceClaims("The module `./runner` does not export `emptyConfig`.")).toEqual([{ kind: "export", name: "emptyConfig", scope: "./runner" }]);
    expect(absenceClaims("Module '\"../checks/runner\"' has no exported member 'runChecks'.")[0]).toMatchObject({ kind: "export", name: "runChecks" });
    expect(absenceClaims("`budget` is not imported, so `budget.deadline` throws a ReferenceError.")).toEqual([{ kind: "import", name: "budget" }]);
    expect(absenceClaims("Missing import of `runChecks` in pipeline.ts.")).toEqual([{ kind: "import", name: "runChecks" }]);
    expect(absenceClaims("`zod` is not a dependency of this package.")).toEqual([{ kind: "module", name: "zod" }]);
    expect(absenceClaims("Cannot find module '@acme/api'.")).toEqual([{ kind: "module", name: "@acme/api" }]);
    expect(absenceClaims("The file `src/router.ts` does not exist.")).toEqual([{ kind: "path", name: "src/router.ts" }]);
  });

  it("reads Portuguese claims", () => {
    expect(absenceClaims("`emptyConfig` não existe em `runner.ts`.")).toEqual([{ kind: "symbol", name: "emptyConfig", scope: "runner.ts" }]);
    expect(absenceClaims("`runChecks` não é exportado.")).toEqual([{ kind: "export", name: "runChecks" }]);
    expect(absenceClaims("`budget` não foi importado no arquivo.")).toEqual([{ kind: "import", name: "budget" }]);
  });

  it("ignores runtime state, members, conditionals and ordinary words", () => {
    expect(absenceClaims("`profile` does not exist on guest users, so the page crashes.")).toEqual([]);
    expect(absenceClaims("`user.profile` does not exist for guests.")).toEqual([]);
    expect(absenceClaims("`token` is not defined when the flag is off.")).toEqual([]);
    expect(absenceClaims("If `cacheKey` does not exist, the loader falls back to the network.")).toEqual([]);
    expect(absenceClaims("The guard does not exist anymore, so retries double-charge.")).toEqual([]);
    expect(absenceClaims("This value is not exported.")).toEqual([]);
    expect(absenceClaims("```ts\n// emptyConfig does not exist\n```")).toEqual([]);
  });
});

describe("declarations, exports and imports", () => {
  it("finds TypeScript exports, export lists, aliases and CommonJS", () => {
    expect(findExport(RUNNER, "runner.ts", "emptyConfig")).toEqual({ line: 7 });
    expect(findExport(RUNNER, "runner.ts", "CheckConfig")).toEqual({ line: 3 });
    expect(findExport(RUNNER, "runner.ts", "evaluate")).toBeNull();
    expect(findExport("const a = 1;\nconst b = 2;\nexport { a, b as beta };\n", "x.ts", "beta")).toEqual({ line: 3 });
    expect(findExport("const a = 1;\nexport { a as alpha };\n", "x.ts", "a")).toBeNull();
    expect(findExport("function run() {}\nmodule.exports = { run, stop: halt };\n", "x.cjs", "stop")).toEqual({ line: 2 });
    expect(findExport("exports.handler = async () => {};\n", "x.js", "handler")).toEqual({ line: 1 });
    expect(findExport('// export function ghost() {}\nconst s = "export const ghost = 1";\n', "x.ts", "ghost")).toBeNull();
    expect(findExport(INDEX, "index.ts", "emptyConfig")).toEqual({ line: 0, starSpecifiers: ["./checks/runner.ts"] });
  });

  it("finds declarations in several languages", () => {
    expect(findDeclaration(RUNNER, "runner.ts", "evaluate")).toBe(20);
    expect(findDeclaration(PIPELINE, "pipeline.ts", "start")).toBe(5);
    expect(findDeclaration(FILES["tools/report.py"]!, "tools/report.py", "total")).toBe(7);
    expect(findDeclaration("package main\n\nfunc (s *Server) Close() error {\n\treturn nil\n}\n", "server.go", "Close")).toBe(3);
    expect(findDeclaration("pub(crate) fn parse_line(input: &str) -> Line {\n    todo!()\n}\n", "lib.rs", "parse_line")).toBe(1);
    expect(findDeclaration("class Ledger {\n  public long balance(String id) {\n    return 0;\n  }\n}\n", "Ledger.java", "balance")).toBe(2);
    expect(findDeclaration(RUNNER, "runner.ts", "missingThing")).toBeNull();
  });

  it("finds imports", () => {
    expect(findImport(PIPELINE, "pipeline.ts", "runChecks")).toBe(1);
    expect(findImport(PIPELINE, "pipeline.ts", "budget")).toBe(2);
    expect(findImport("const { readFile: rf } = require('fs');\n", "x.js", "rf")).toBe(1);
    expect(findImport("import React, { useState } from 'react';\n", "x.tsx", "useState")).toBe(1);
    expect(findImport(FILES["tools/report.py"]!, "tools/report.py", "OrderedDict")).toBe(1);
    expect(findImport(PIPELINE, "pipeline.ts", "emptyConfigs")).toBeNull();
  });

  it("resolves the scope a claim names", () => {
    const tree = Object.keys(FILES);
    expect(resolveScope("apps/api/src/checks/runner.ts", "apps/api/src/review/pipeline.ts", tree)).toBe("apps/api/src/checks/runner.ts");
    expect(resolveScope("runner.ts", "apps/api/src/review/pipeline.ts", tree)).toBe("apps/api/src/checks/runner.ts");
    expect(resolveScope("../checks/runner", "apps/api/src/review/pipeline.ts", tree)).toBe("apps/api/src/checks/runner.ts");
    expect(resolveScope("./runner", "apps/api/src/review/pipeline.ts", tree)).toBe("apps/api/src/checks/runner.ts");
    expect(resolveScope("nowhere.ts", "apps/api/src/review/pipeline.ts", tree)).toBeNull();
  });
});

describe("refuteAbsence", () => {
  const at = "apps/api/src/review/pipeline.ts";

  it("refutes the PR #31 shape: an exported helper said not to exist", async () => {
    const refuted = await refuteAbsence(absenceClaims("`emptyConfig` does not exist, so `start()` throws."), at, source());
    expect(refuted?.evidence).toEqual({ path: "apps/api/src/checks/runner.ts", line: 7, text: "export function emptyConfig(): CheckConfig {" });
  });

  it("refutes scoped export claims, through `export *` re-exports too", async () => {
    expect((await refuteAbsence([{ kind: "export", name: "emptyConfig", scope: "runner.ts" }], at, source()))?.evidence.line).toBe(7);
    const viaIndex = await refuteAbsence([{ kind: "export", name: "runChecks", scope: "apps/api/src/index.ts" }], at, source());
    expect(viaIndex?.evidence).toMatchObject({ path: "apps/api/src/checks/runner.ts", line: 11 });
    expect((await refuteAbsence([{ kind: "export", name: "ReviewPipeline", scope: "apps/api/src/index.ts" }], at, source()))?.evidence.line).toBe(2);
  });

  it("refutes import, module and path claims", async () => {
    expect((await refuteAbsence([{ kind: "import", name: "budget" }], at, source()))?.evidence).toMatchObject({ path: at, line: 2 });
    expect((await refuteAbsence([{ kind: "module", name: "zod" }], at, source()))?.evidence).toEqual({ path: "apps/api/package.json", text: "dependencies.zod" });
    expect((await refuteAbsence([{ kind: "module", name: "@acme/api/schema" }], at, source()))?.evidence.text).toBe('workspace package "@acme/api"');
    expect((await refuteAbsence([{ kind: "path", name: "apps/api/src/checks/runner" }], at, source()))?.evidence.path).toBe("apps/api/src/checks/runner.ts");
  });

  it("reads a dependency only from manifests above the finding, and a workspace name from any", async () => {
    const files: Record<string, string> = {
      "package.json": '{"devDependencies":{"vitest":"4"}}',
      "apps/web/package.json": '{"name":"@acme/web","dependencies":{"zod":"4"}}',
      "apps/api/package.json": '{"dependencies":{"hono":"4"}}',
    };
    const tree: AbsenceSource = { tree: Object.keys(files), read: async (path) => files[path] ?? null };
    const refute = async (name: string) => (await refuteAbsence([{ kind: "module", name }], "apps/api/src/a.ts", tree))?.evidence.path;
    expect(await refute("zod")).toBeUndefined();
    expect(await refute("hono")).toBe("apps/api/package.json");
    expect(await refute("vitest")).toBe("package.json");
    expect(await refute("@acme/web")).toBe("apps/web/package.json");
  });

  it("never refutes without positive evidence", async () => {
    expect(await refuteAbsence([{ kind: "symbol", name: "loadConfig" }], at, source())).toBeNull();
    expect(await refuteAbsence([{ kind: "export", name: "evaluate", scope: "runner.ts" }], at, source())).toBeNull();
    expect(await refuteAbsence([{ kind: "import", name: "parseChecks" }], at, source())).toBeNull();
    expect(await refuteAbsence([{ kind: "module", name: "lodash" }], at, source())).toBeNull();
    expect(await refuteAbsence([{ kind: "path", name: "src/router.ts" }], at, source())).toBeNull();
    // A local, unexported helper elsewhere does not refute an unscoped claim.
    expect(await refuteAbsence([{ kind: "symbol", name: "evaluate" }], at, source())).toBeNull();
  });

  it("checks a local claim against the finding's own file only", async () => {
    const files = { ...FILES, "apps/api/src/review/retry.ts": "export function backoff(n: number) {\n  return n * 100;\n}\n" };
    // `backoff` is exported elsewhere but neither declared nor imported in pipeline.ts: the claim stands.
    for (const text of ["`backoff` is not defined, so `start()` throws a ReferenceError.", "`backoff` does not exist in this file.", "`backoff` não existe neste arquivo."]) {
      const claims = absenceClaims(text);
      expect(claims, text).toEqual([{ kind: "symbol", name: "backoff", local: true }]);
      expect(await refuteAbsence(claims, at, source(files)), text).toBeNull();
    }
    // Imported by name and exported by the module it comes from: refuted with the export.
    expect((await refuteAbsence(absenceClaims("`emptyConfig` is not defined here."), at, source()))?.evidence).toMatchObject({ path: "apps/api/src/checks/runner.ts", line: 7 });
  });

  it("follows only the imports that bind the claimed name", async () => {
    // pipeline.ts imports runner.ts for other names; runner.ts's own import of `parseChecks` is not followed from here.
    const files = { ...FILES, "apps/api/src/checks/runner.ts": `${RUNNER}\nexport const retryLimit = 3;\n` };
    const src = source(files, { maxScanFiles: 0 });
    expect(await refuteAbsence([{ kind: "symbol", name: "retryLimit" }], at, src)).toBeNull();
    expect((await refuteAbsence([{ kind: "symbol", name: "runChecks" }], at, src))?.evidence).toMatchObject({ path: "apps/api/src/checks/runner.ts", line: 11 });
  });

  it("bounds every read of a finding, followed imports included", async () => {
    const files: Record<string, string> = {};
    const imports = Array.from({ length: 30 }, (_, i) => `import { v${i} } from "./m${i}";`).join("\n");
    files["src/main.ts"] = `${imports}\nexport const run = () => missing();\n`;
    for (let i = 0; i < 30; i += 1) files[`src/m${i}.ts`] = `export * from "./deep${i}";\nexport const v${i} = ${i};\n`;
    const src = source(files, { maxReads: 10 });
    const claims = absenceClaims("`missing` does not exist. `alsoMissing` is not defined. `thirdOne` does not exist.");
    expect(claims).toHaveLength(3);
    expect(await refuteAbsence(claims, "src/main.ts", src)).toBeNull();
    expect(new Set(src.reads).size).toBeLessThanOrEqual(10);
  });

  it("bounds the tree scan", async () => {
    const files: Record<string, string> = { "src/a.ts": "export const x = 1;\n" };
    for (let i = 0; i < 100; i += 1) files[`src/f${String(i).padStart(3, "0")}.ts`] = "export const y = 1;\n";
    files["src/zz_last.ts"] = "export const farAway = 1;\n";
    const src = source(files, { maxScanFiles: 10 });
    expect(await refuteAbsence([{ kind: "symbol", name: "farAway" }], "src/a.ts", src)).toBeNull();
    expect(src.reads.length).toBeLessThanOrEqual(12);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Rejected-finding memory
// ---------------------------------------------------------------------------------------------------------------

describe("rejected-finding memory", () => {
  const rejected = (overrides: Partial<RejectedFingerprint> & { title: string }): RejectedFingerprint => ({
    ...findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category: "correctness", title: overrides.title }),
    prNumber: 12,
    ...overrides,
  });

  it("tokenizes titles into stemmed significant words", () => {
    expect(fingerprintTokens("Missing `await` on saveOrder() at line 40")).toEqual(["await", "miss", "order", "save"]);
    expect(fingerprintTokens("Status of the class analysis checks")).toEqual(["analysis", "check", "class", "status"]);
    expect(tokenJaccard(["a", "b"], ["a", "b"])).toBe(1);
    expect(tokenJaccard([], [])).toBe(0);
  });

  it("matches a reworded repeat in the same PR", () => {
    const draft = findingFingerprint({ path: "./src/billing/refund.ts", symbol: "refund", category: "Correctness", title: "Refund amount not rounded to cents" });
    const prior = rejected({ title: "Refund amount is not rounded to whole cents" });
    const match = matchRejected(draft, [prior], 12);
    expect(match?.scope).toBe("same_pr");
    expect(match!.similarity).toBeGreaterThanOrEqual(SAME_PR_SIMILARITY);
  });

  it("does not match another symbol, path or category", () => {
    const prior = rejected({ title: "Refund amount not rounded to cents" });
    const title = "Refund amount not rounded to cents";
    expect(matchRejected(findingFingerprint({ path: "src/billing/refund.ts", symbol: "chargeback", category: "correctness", title }), [prior], 12)).toBeNull();
    expect(matchRejected(findingFingerprint({ path: "src/billing/invoice.ts", symbol: "refund", category: "correctness", title }), [prior], 12)).toBeNull();
    expect(matchRejected(findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category: "performance", title }), [prior], 12)).toBeNull();
    // An unrelated defect in the same function.
    expect(matchRejected(findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category: "correctness", title: "Refund skips the ledger lock on retry" }), [prior], 12)).toBeNull();
  });

  it("treats an unknown symbol as compatible within one PR only", () => {
    const prior = rejected({ title: "Refund amount not rounded to cents", symbol: "" });
    const draft = findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category: "correctness", title: "Refund amount not rounded to cents" });
    expect(matchRejected(draft, [prior], 12)?.scope).toBe("same_pr");
    expect(matchRejected(draft, [{ ...prior, prNumber: 3 }], 12)).toBeNull();
  });

  it("matches across PRs only when near-identical and never for security or data loss", () => {
    const title = "Refund amount not rounded to cents";
    const draft = findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category: "correctness", title });
    expect(matchRejected(draft, [rejected({ title, prNumber: 3 })], 12)?.scope).toBe("repo");
    // One extra word is still the same claim; a rewording is not.
    expect(matchRejected(draft, [rejected({ title: "Refund amount is not rounded to whole cents", prNumber: 3 })], 12)?.scope).toBe("repo");
    const loose = rejected({ title: "Refund total not rounded to whole cents before saving", prNumber: 3 });
    expect(tokenJaccard(draft.tokens, loose.tokens)).toBeLessThan(CROSS_PR_SIMILARITY);
    expect(matchRejected(draft, [loose], 12)).toBeNull();
    const security = findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category: "security", title });
    expect(matchRejected(security, [{ ...rejected({ title, prNumber: 3 }), category: "security" }], 12)).toBeNull();
    expect(matchRejected(security, [{ ...rejected({ title }), category: "security" }], 12)?.scope).toBe("same_pr");
    // Any security or data-loss flavour, not only the canonical names.
    for (const category of ["auth-bypass", "xss", "sql-injection", "secret-leak", "data-corruption"]) {
      const draftOf = findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category, title });
      expect(matchRejected(draftOf, [{ ...rejected({ title, prNumber: 3 }), category: draftOf.category }], 12), category).toBeNull();
    }
  });

  it("honors the memory mode", () => {
    const title = "Refund amount not rounded to cents";
    const draft = findingFingerprint({ path: "src/billing/refund.ts", symbol: "refund", category: "correctness", title });
    expect(matchRejected(draft, [rejected({ title, prNumber: 3 })], 12, "same_pr")).toBeNull();
    expect(matchRejected(draft, [rejected({ title })], 12, "same_pr")?.scope).toBe("same_pr");
    expect(matchRejected(draft, [rejected({ title })], 12, "off")).toBeNull();
  });

  it("names the enclosing declaration", () => {
    expect(enclosingSymbolName(PIPELINE, "pipeline.ts", 6)).toBe("Pipeline.start");
    expect(enclosingSymbolName(RUNNER, "runner.ts", 14, 15)).toBe("runChecks");
    expect(enclosingSymbolName(RUNNER, "runner.ts", 1)).toBe("");
    expect(enclosingSymbolName("whatever", "notes.md", 1)).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The whole gate stage
// ---------------------------------------------------------------------------------------------------------------

describe("runEvidenceGates", () => {
  const draft = (id: string, overrides: Partial<GateDraft>): GateDraft => ({
    id,
    path: "apps/api/src/review/pipeline.ts",
    line: 7,
    severity: "high",
    category: "correctness",
    title: "Deadline doubles the configured limit",
    body: "`budget.deadline(limit)` returns `limit * 2`, so `runChecks` runs twice as many checks as configured.",
    quote: "const deadline = budget.deadline(limit);",
    ...overrides,
  });
  const headFiles = new Map(Object.entries(FILES));
  const settings = { quote: "required", hedging: true, rejectedMemory: "repo" } as const;
  const base = { prNumber: 44, headFiles, diffFiles: [...PIPELINE_DIFF, ...RUNNER_DIFF], rejected: [], settings, absence: source() };

  it("gives every draft one outcome and counts drops by reason", async () => {
    const drafts = [
      draft("ok", {}),
      draft("moved", { line: 2 }),
      draft("invented", { quote: "const deadline = Date.now() + limit;" }),
      draft("unchanged", { path: "apps/api/src/checks/runner.ts", line: 7, quote: "return { checks: [] };", title: "Empty config drops defaults", body: "`emptyConfig` returns no checks, so defaults are lost." }),
      draft("security-unchanged", { path: "apps/api/src/checks/runner.ts", line: 21, category: "security", quote: "return parseChecks(check);", title: "Unsanitized check names reach the parser", body: "`check` comes from the request body and is parsed without validation, allowing injection." }),
      draft("hedge", { title: "Verify the deadline unit", body: "Please confirm `deadline` is in milliseconds." }),
      draft("absent", { line: 6, quote: "const config = emptyConfig();", title: "Call to a function that does not exist", body: "`emptyConfig` does not exist, so `start()` throws a ReferenceError." }),
      draft("noquote", { quote: undefined as unknown as string }),
    ].map((d) => {
      if (d.quote === undefined) delete (d as { quote?: string }).quote;
      return d;
    });
    const { results, summary } = await runEvidenceGates({ ...base, drafts });
    const by = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(by.ok).toMatchObject({ outcome: "passed", dropped: false, line: 7, symbol: "Pipeline.start" });
    expect(by.moved).toMatchObject({ outcome: "reanchored", line: 7, detail: "re-anchored 2 → 7" });
    expect(by.invented).toMatchObject({ outcome: "quote_not_found", dropped: true });
    expect(by.unchanged).toMatchObject({ outcome: "unchanged_code", dropped: true });
    expect(by["security-unchanged"]).toMatchObject({ outcome: "passed", dropped: false });
    expect(by.hedge).toMatchObject({ outcome: "hedging", dropped: true });
    expect(by.absent).toMatchObject({ outcome: "absence_refuted", dropped: true });
    expect(by.absent?.detail).toContain("apps/api/src/checks/runner.ts:7");
    expect(by.noquote).toMatchObject({ outcome: "unanchored", dropped: false, detail: "no quote" });
    expect(summary).toEqual({
      checked: 8,
      kept: 4,
      dropped: { quote_not_found: 1, unchanged_code: 1, hedging: 1, absence_refuted: 1 },
      reanchored: 1,
      unanchored: 1,
    });
    expect(formatGateSummary(summary)).toBe(
      "evidence gates: 8 checked, 4 dropped (1 quote not found, 1 unchanged code, 1 hedging, 1 absence refuted), 1 re-anchored, 1 unanchored",
    );
  });

  it("keeps a missing quote unanchored under prefer, and skips quote checks when off", async () => {
    const invented = draft("x", { quote: "const deadline = Date.now() + limit;" });
    const prefer = await runEvidenceGates({ ...base, drafts: [invented], settings: { ...settings, quote: "prefer" } });
    expect(prefer.results[0]).toMatchObject({ outcome: "unanchored", dropped: false, detail: "quote not found in the head file" });
    const off = await runEvidenceGates({ ...base, drafts: [draft("y", { path: "apps/api/src/checks/runner.ts", line: 7, quote: "return { checks: [] };" })], settings: { ...settings, quote: "off" } });
    expect(off.results[0]).toMatchObject({ outcome: "passed", line: 7 });
  });

  it("never drops a security finding for hedged wording", async () => {
    const speculative = { title: "Token could be replayed", body: "A captured token could be replayed by an attacker until it expires." };
    const { results } = await runEvidenceGates({ ...base, drafts: [draft("sec", { ...speculative, category: "security" }), draft("plain", speculative)] });
    expect(results.map((r) => r.outcome)).toEqual(["passed", "hedging"]);
  });

  it("keeps drafts whose head file is unreadable", async () => {
    const { results } = await runEvidenceGates({ ...base, headFiles: new Map(), drafts: [draft("z", {})] });
    expect(results[0]).toMatchObject({ outcome: "unanchored", detail: "head file unavailable", symbol: "" });
  });

  it("drops a repeat of a rejected finding and can turn the hedging gate off", async () => {
    const prior: RejectedFingerprint = {
      ...findingFingerprint({ path: "apps/api/src/review/pipeline.ts", symbol: "Pipeline.start", category: "correctness", title: "Deadline doubles the configured limit" }),
      prNumber: 44,
      title: "Deadline doubles the configured limit",
    };
    const { results } = await runEvidenceGates({ ...base, rejected: [prior], drafts: [draft("again", {})] });
    expect(results[0]).toMatchObject({ outcome: "previously_rejected", dropped: true });
    const hedge = draft("h", { title: "Verify the deadline unit", body: "Please confirm `deadline` is in milliseconds." });
    const off = await runEvidenceGates({ ...base, drafts: [hedge], settings: { ...settings, hedging: false } });
    expect(off.results[0]?.dropped).toBe(false);
  });

  it("merges extra path claims and survives a failing reader", async () => {
    const claim = draft("p", { title: "Imports a missing module file", body: "The import points at a file that is gone." });
    const { results } = await runEvidenceGates({ ...base, drafts: [claim], extraClaims: () => [{ kind: "path", name: "apps/api/src/review/budget.ts" }] });
    expect(results[0]).toMatchObject({ outcome: "absence_refuted" });
    const broken: AbsenceSource = { tree: Object.keys(FILES), read: () => Promise.reject(new Error("r2 down")) };
    const failed = await runEvidenceGates({ ...base, absence: broken, drafts: [draft("q", { line: 6, quote: "const config = emptyConfig();", body: "`emptyConfig` does not exist." })] });
    expect(failed.results[0]?.dropped).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Profile knobs
// ---------------------------------------------------------------------------------------------------------------

describe("gate profile knobs", () => {
  it("default to required / on / repo and read from .prunae.yaml, including a bare off", () => {
    const defaults = resolveReviewProfile();
    expect([defaults.values["gates.quote"], defaults.values["gates.hedging"], defaults.values["gates.rejected_memory"]]).toEqual(["required", true, "repo"]);
    expect(formatProfileLine(defaults)).not.toContain("gate");
    const file = fileLayerFromYaml({ gates: { quote: false, hedging: false, rejected_memory: "same_pr" } });
    expect(file.warnings).toEqual([]);
    const profile = resolveReviewProfile({ file: file.layer });
    expect(profile.values["gates.quote"]).toBe("off");
    expect(profile.sources["gates.quote"]).toBe("file");
    expect(formatProfileLine(profile)).toContain("quote gate off · hedging gate off · rejected memory same pr");
    const bad = fileLayerFromYaml({ gates: { quote: "sometimes" } });
    expect(bad.warnings.join("\n")).toContain("gates.quote");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Shapes seen on real reviews (reworded for these tests)
// ---------------------------------------------------------------------------------------------------------------

describe("real-world shapes", () => {
  it("drops 'Blocker' requests that only ask to confirm an export or a config value", () => {
    for (const [title, body] of [
      ["Confirm `resolveRoute` is exported from installations", "Verify that `resolveRoute` is exported, otherwise the webhook handler will not compile."],
      ["Ensure the migration is reversible", "Make sure the down migration restores the dropped column."],
      ["Could potentially leak tokens in logs", "If the error includes headers, tokens might be logged."],
      ["Consider adding a regression test", "A test for the partial verdict would help prevent regressions."],
      ["Verifique se a chave é única por tenant", "Talvez a chave do cache colida entre organizações; confirme antes de publicar."],
      ["Should this be awaited?", "The promise returned by `flush()` is not awaited here."],
    ]) {
      expect(classifyHedging(title!, body!), title).toMatchObject({ hedged: true });
    }
  });

  it("keeps concrete findings written in a reviewer's usual imperative style", () => {
    for (const [title, body] of [
      ["Await `flush()` before returning", "`flush()` is not awaited, so the handler returns before the ledger rows are written and they are lost when the isolate stops."],
      ["Ensure retries do not double-charge", "On a 502 the charge is retried without the idempotency key, so the customer is charged twice."],
      ["Validate `path` before reading", "`path` comes from the query string and reaches `readFile` unchecked: path traversal exposes any file in the bucket."],
      ["Use integer cents for totals", "`0.1 + 0.2` yields 0.30000000000000004, so `total` returns the wrong amount on every third invoice."],
    ]) {
      expect(classifyHedging(title!, body!), title).toMatchObject({ hedged: false });
    }
  });

  it("refutes 'not exported' and 'not imported' claims with the declaration's location", async () => {
    const claims = absenceClaims("`runChecks` is not exported from `../checks/runner`, and `emptyConfig` is not imported in pipeline.ts.");
    expect(claims).toEqual([{ kind: "export", name: "runChecks", scope: "../checks/runner" }]);
    const refuted = await refuteAbsence(claims, "apps/api/src/review/pipeline.ts", source());
    expect(refuted?.evidence).toMatchObject({ path: "apps/api/src/checks/runner.ts", line: 11 });
    const second = absenceClaims("`emptyConfig` is not imported in pipeline.ts.");
    expect((await refuteAbsence(second, "apps/api/src/review/pipeline.ts", source()))?.evidence).toMatchObject({ path: "apps/api/src/review/pipeline.ts", line: 1 });
  });
});
