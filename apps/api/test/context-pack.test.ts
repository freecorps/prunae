import { contextTarget } from "../src/context/contextPack.ts";
import { env } from "cloudflare:test";
import { chunkDiffFiles, estimateTokens, parseUnifiedDiff, type ReviewPart } from "@freecorps/prunae-core";
import { describe, expect, it } from "vitest";
import type { FetchLike } from "../src/github/auth.ts";
import { GitHubClient } from "../src/github/client.ts";
import {
  CONTEXT_SECTION_KINDS,
  SnapshotCache,
  buildContextPack,
  documentHeadings,
  instructionDirectories,
  loadInstructionFiles,
  renderContextPack,
  selectLearnedRules,
  type LearnedRuleInput,
} from "../src/context/index.ts";

const OWNER = "acme";
const REPO = "app";

const INVOICE = `import { computeTax, roundCents } from "./tax";

export interface Invoice {
  id: string;
  total: number;
}

export function createInvoice(id: string, amount: number): Invoice {
  const total = roundCents(amount + computeTax(amount));
  return { id, total };
}

export function unrelated(): number {
  return 42;
}
`;

const TAX = `export const RATE = 0.2;

export function computeTax(amount: number): number {
  return amount * RATE;
}

export function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}
`;

const LEDGER = `import { createInvoice } from "./invoice";

export class Ledger {
  record(id: string, amount: number) {
    const invoice = createInvoice(id, amount);
    return invoice.total;
  }
}
`;

const SIBLING_TEST = `import { describe, expect, it } from "vitest";
import { createInvoice } from "./invoice";

describe("createInvoice", () => {
  it("adds tax", () => {
    expect(createInvoice("a", 100).total).toBe(120);
  });
});
`;

const FILES: Record<string, string> = {
  "AGENTS.md": "# Root rules\nAlways check authorization on billing endpoints.\n",
  ".prunae.yaml": "exclude:\n  - dist/**\n",
  "src/AGENTS.md": "# src rules\nPrefer pure functions.\n",
  "src/billing/REVIEW.md": "Money is integer cents; never use floats for totals.\n",
  "src/billing/invoice.ts": INVOICE,
  "src/billing/tax.ts": TAX,
  "src/billing/ledger.ts": LEDGER,
  "src/billing/invoice.test.ts": SIBLING_TEST,
  "test/billing/invoice.test.ts": `import { createInvoice } from "../../src/billing/invoice";\ntest("mirror", () => createInvoice("b", 1));\n`,
  "src/other/x.ts": "export const x = 1;\n",
};
const BINARY_PATH = "assets/logo.png";

const DIFF = `diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts
--- a/src/billing/invoice.ts
+++ b/src/billing/invoice.ts
@@ -8,4 +8,4 @@ export interface Invoice {
 export function createInvoice(id: string, amount: number): Invoice {
-  const total = amount;
+  const total = roundCents(amount + computeTax(amount));
   return { id, total };
 }
`;

function base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A real `GitHubClient` whose `fetch` serves a tiny repository and records every request. */
function fakeGitHub(files: Record<string, string> = FILES) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(input);
    calls.push(`${url.pathname}${url.search}`);
    const tree = /^\/repos\/acme\/app\/git\/trees\/([^/]+)$/.exec(url.pathname);
    if (tree) {
      const entries = [...Object.keys(files), BINARY_PATH].sort().map((path) => ({
        path,
        mode: "100644",
        type: "blob",
        sha: `blob-${path.length}`,
        size: files[path]?.length ?? 4,
      }));
      return json({ sha: tree[1], truncated: false, tree: [{ path: "src", mode: "040000", type: "tree", sha: "t1" }, ...entries] });
    }
    const contents = /^\/repos\/acme\/app\/contents\/(.+)$/.exec(url.pathname);
    if (contents) {
      const path = decodeURIComponent(contents[1] ?? "");
      if (path === BINARY_PATH) {
        return json({ type: "file", path, sha: "png", size: 4, encoding: "base64", content: btoa("\x89PNG\x00\xff\xfe") });
      }
      const text = files[path];
      if (text === undefined) return json({ message: "Not Found" }, 404);
      return json({ type: "file", path, sha: `sha-${path.length}`, size: text.length, encoding: "base64", content: base64(text) });
    }
    return json({ message: "unexpected" }, 500);
  };
  const client = new GitHubClient({ auth: { token: "ghs_test" }, fetch: fetchImpl, sleep: async () => {} });
  return { client, calls };
}

function newCache(client: GitHubClient): SnapshotCache {
  return new SnapshotCache({ bucket: env.EMBER_FILES, github: client, owner: OWNER, repo: REPO });
}

function part(): ReviewPart {
  const parts = chunkDiffFiles(parseUnifiedDiff(DIFF));
  expect(parts).toHaveLength(1);
  return parts[0] as ReviewPart;
}

const RULES: LearnedRuleInput[] = [
  { id: "r1", rule: "Use integer cents for money.", pathGlob: "src/billing/**", active: true, hitCount: 4 },
  { id: "r2", rule: "Log every webhook delivery id.", active: true, hitCount: 1 },
  { id: "r3", rule: "Inactive rule.", active: false },
  { id: "r4", rule: "Frontend only.", pathGlob: "apps/web/**", active: true },
  { id: "r5", rule: "Other repository.", repoId: "repo-2", active: true },
  { id: "r6", rule: "This repository.", repoId: "repo-1", active: true, rationale: "seen  twice\nin review" },
];

function fencesBalanced(text: string): boolean {
  const open: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^(`{3,})(\w*)$/.exec(line);
    if (!m) continue;
    const fence = m[1] as string;
    if (open.length > 0 && open[open.length - 1] === fence && m[2] === "") open.pop();
    else open.push(fence);
  }
  return open.length === 0;
}

describe("SnapshotCache (R2)", () => {
  it("reuses symbols across renames, isolates languages and invalidates changed content", async () => {
    const { client } = fakeGitHub();
    const text = "// filler\n".repeat(4000) + "export function calculate() { return 1; }";
    const cold = newCache(client);
    const [symbols, shared] = await Promise.all([cold.getSymbols("a.ts", text), cold.getSymbols("b.ts", text)]);
    expect(symbols[0]?.name).toBe("calculate");
    expect(shared).toEqual(symbols);
    expect(cold.stats()).toMatchObject({ memoryHits: 1, r2Writes: 1 });
    const warm = newCache(client);
    expect(await warm.getSymbols("renamed.ts", text)).toEqual(symbols);
    expect(warm.stats().r2Hits).toBe(1);
    expect(await warm.getSymbols("a.py", text)).toEqual([]);
    expect((await warm.getSymbols("a.ts", text.replace("calculate", "changed")))[0]?.name).toBe("changed");
    await warm.getSymbols("tiny.ts", "const x = 1;");
    expect(warm.stats()).toMatchObject({ r2Hits: 1, r2Writes: 2, githubFetches: 0 });
  });

  it("still extracts symbols when derived storage fails", async () => {
    const { client } = fakeGitHub();
    const unavailable = async () => { throw new Error("offline"); };
    const cache = new SnapshotCache({
      bucket: { get: unavailable, put: unavailable } as unknown as R2Bucket,
      github: client, owner: OWNER, repo: REPO,
    });
    const text = "// filler\n".repeat(4000) + "function offline() {}";
    expect((await cache.getSymbols("a.ts", text))[0]?.name).toBe("offline");
    expect(cache.stats().r2WriteErrors).toBe(1);
  });

  it("serves the second read from R2 with zero extra GitHub calls, including cached misses", async () => {
    const sha = "a".repeat(40);
    const first = fakeGitHub();
    const cache = newCache(first.client);

    const [tree, file, missing, binary] = await Promise.all([
      cache.getTree(sha),
      cache.getFile(sha, "src/billing/invoice.ts"),
      cache.getFile(sha, "src/nope.ts"),
      cache.getFile(sha, BINARY_PATH),
    ]);
    expect(tree.files.map((f) => f.path)).toContain("src/billing/tax.ts");
    expect(tree.files.some((f) => f.path === "src")).toBe(false);
    expect(file).toMatchObject({ kind: "text", text: INVOICE });
    expect(missing).toEqual({ kind: "missing", path: "src/nope.ts" });
    expect(binary).toEqual({ kind: "binary", path: BINARY_PATH });
    expect(first.calls).toHaveLength(4);
    expect(cache.stats()).toMatchObject({ githubFetches: 4, r2Writes: 4, r2Hits: 0 });

    const stored = await env.EMBER_FILES.get(cache.fileKey(sha, "src/billing/invoice.ts"));
    expect(await stored?.text()).toBe(INVOICE);
    expect(cache.fileKey(sha, "src/billing/invoice.ts")).toBe(`snapshots/acme/app/${sha}/files/src%2Fbilling%2Finvoice.ts`);
    expect(cache.treeKey(sha)).toBe(`snapshots/acme/app/${sha}/_tree.json`);

    // A fresh instance (new review / new isolate) shares only R2.
    const second = fakeGitHub();
    const warm = newCache(second.client);
    expect(await warm.getText(sha, "src/billing/invoice.ts")).toBe(INVOICE);
    expect(await warm.getFile(sha, "src/nope.ts")).toEqual({ kind: "missing", path: "src/nope.ts" });
    expect(await warm.getFile(sha, BINARY_PATH)).toEqual({ kind: "binary", path: BINARY_PATH });
    expect((await warm.getTree(sha)).files).toEqual(tree.files);
    expect(second.calls).toEqual([]);
    expect(warm.stats()).toMatchObject({ githubFetches: 0, r2Hits: 4 });
  });

  it("deduplicates concurrent reads of the same (sha, path)", async () => {
    const sha = "b".repeat(40);
    const gh = fakeGitHub();
    const cache = newCache(gh.client);
    const results = await Promise.all(Array.from({ length: 6 }, () => cache.getText(sha, "src/billing/tax.ts")));
    expect(new Set(results)).toEqual(new Set([TAX]));
    expect(gh.calls).toHaveLength(1);
    expect(cache.stats()).toMatchObject({ githubFetches: 1, memoryHits: 5 });
  });

  it("rejects mutable refs", () => {
    const cache = newCache(fakeGitHub().client);
    expect(() => cache.getFile("main", "x.ts")).toThrow(RangeError);
  });
});

describe("instructions", () => {
  it("lists directories root first", () => {
    expect(instructionDirectories(["src/billing/invoice.ts", "src/other/x.ts", "README.md"])).toEqual([
      "",
      "src",
      "src/billing",
      "src/other",
    ]);
  });

  it("loads hierarchical files root → deepest, fetching only files present in the tree", async () => {
    const sha = "c".repeat(40);
    const gh = fakeGitHub();
    const cache = newCache(gh.client);
    const tree = await cache.getTree(sha);
    const files = await loadInstructionFiles(cache, sha, ["src/billing/invoice.ts"], { tree });
    expect(files.map((f) => `${f.depth}:${f.path}`)).toEqual(["0:AGENTS.md", "0:.prunae.yaml", "1:src/AGENTS.md", "2:src/billing/REVIEW.md"]);
    expect(gh.calls.filter((c) => c.includes("/contents/"))).toHaveLength(4);

    // Without a tree every candidate is probed once; the 404s are cached too.
    const probe = fakeGitHub();
    const cold = newCache(probe.client);
    const sha2 = "d".repeat(40);
    expect((await loadInstructionFiles(cold, sha2, ["src/billing/invoice.ts"])).map((f) => f.path)).toEqual(files.map((f) => f.path));
    expect(probe.calls).toHaveLength(12);
    await loadInstructionFiles(newCache(probe.client), sha2, ["src/billing/invoice.ts"]);
    expect(probe.calls).toHaveLength(12);
  });

  it("selects active learned rules by repo and glob, repo-wide first", () => {
    expect(selectLearnedRules(RULES, ["src/billing/invoice.ts"], { repoId: "repo-1" }).map((r) => r.id)).toEqual(["r2", "r6", "r1"]);
    expect(selectLearnedRules(RULES, ["src/other/x.ts"]).map((r) => r.id)).toEqual(["r2"]);
  });
});

describe("buildContextPack", () => {
  it("scales supplementary context by complexity without reducing sensitive or split parts", () => {
    const original = part();
    const file = { ...original.files[0]!, path: "src/format.ts", hunks: original.files[0]!.hunks.slice(0, 1) };
    const small = { ...original, files: [file], estimatedTokens: 100 };
    expect(contextTarget(small, 16_000)).toBe(8_000);
    expect(contextTarget({ ...small, estimatedTokens: 4_000 }, 16_000)).toBe(12_000);
    expect(contextTarget({ ...small, files: [file, file, file, file, file] }, 16_000)).toBe(16_000);
    expect(contextTarget({ ...small, overBudget: true }, 500)).toBe(500);
    expect(contextTarget({ ...small, files: [{ ...file, path: "src/auth.ts" }] }, 500)).toBe(500);
  });

  it("assembles instructions, enclosing code, definitions, call sites and untouched tests", async () => {
    const sha = "e".repeat(40);
    const gh = fakeGitHub();
    const pack = await buildContextPack({
      cache: newCache(gh.client),
      headSha: sha,
      part: part(),
      learnedRules: RULES,
      repoId: "repo-1",
      touchedPaths: ["src/billing/invoice.ts", "test/billing/invoice.test.ts"],
    });
    const text = renderContextPack(pack);
    expect(pack.sections.map((s) => s.kind)).toEqual([...CONTEXT_SECTION_KINDS]);

    const [instructions, enclosing, references, tests] = pack.sections;
    expect(instructions?.blocks.map((b) => b.title)).toEqual([
      "AGENTS.md",
      ".prunae.yaml",
      "src/AGENTS.md",
      "src/billing/REVIEW.md",
      "Log every webhook delivery id.",
      "This repository.",
      "Use integer cents for money.",
    ]);
    expect(text).toContain("- Learned rule (applies to `src/billing/**`): Use integer cents for money.");
    expect(text).toContain("- Learned rule: This repository. — seen twice in review");

    expect(enclosing?.blocks).toHaveLength(1);
    expect(enclosing?.blocks[0]).toMatchObject({ kind: "enclosing", path: "src/billing/invoice.ts", startLine: 8, endLine: 11, excerpt: false });
    expect(text).toContain("### function `createInvoice` — src/billing/invoice.ts:8-11");
    expect(text).toContain("9   const total = roundCents(amount + computeTax(amount));");
    expect(text).not.toContain("export function unrelated");

    expect(references?.blocks.map((b) => b.title)).toEqual(["definition of roundCents", "definition of computeTax", "use of createInvoice"]);
    expect(text).toContain("### definition of `computeTax` (function) — src/billing/tax.ts:3-5");
    expect(text).toContain("### use of `createInvoice` — src/billing/ledger.ts:5 in method `record`");

    expect(tests?.blocks.map((b) => b.path)).toEqual(["src/billing/invoice.test.ts"]);
    expect(text).not.toContain("test/billing/invoice.test.ts");

    // Instructions come first, tests last.
    expect(text.indexOf("## Repository instructions")).toBeLessThan(text.indexOf("## Enclosing definitions"));
    expect(text.indexOf("## Related definitions")).toBeLessThan(text.indexOf("## Related tests"));

    expect(pack.diagnostics.budgetUsed).toBe(estimateTokens(text));
    expect(pack.diagnostics.budgetUsed).toBeLessThanOrEqual(16_000);
    expect(pack.diagnostics.truncatedSections).toEqual([]);
    expect(pack.diagnostics.githubFetches).toBe(gh.calls.length);
    expect(pack.diagnostics.githubFetches).toBeGreaterThan(0);
    expect(gh.calls.some((c) => c.includes("src%2FAGENTS.md") || c.includes("/contents/src/billing/AGENTS.md"))).toBe(false);
    expect(fencesBalanced(text)).toBe(true);
  });

  it("rebuilds from R2 alone with zero GitHub calls and identical output", async () => {
    const sha = "f".repeat(40);
    const cold = fakeGitHub();
    const first = await buildContextPack({ cache: newCache(cold.client), headSha: sha, part: part(), learnedRules: RULES });
    expect(first.diagnostics.githubFetches).toBeGreaterThan(0);

    const warm = fakeGitHub();
    const cache = newCache(warm.client);
    const second = await buildContextPack({ cache, headSha: sha, part: part(), learnedRules: RULES });
    expect(warm.calls).toEqual([]);
    expect(second.diagnostics.githubFetches).toBe(0);
    expect(second.diagnostics.cacheHits).toBe(first.diagnostics.githubFetches);
    expect(renderContextPack(second)).toBe(renderContextPack(first));

    // Same cache instance, another part/critique batch: served from memory.
    const third = await buildContextPack({ cache, headSha: sha, part: part(), learnedRules: RULES });
    expect(third.diagnostics.githubFetches).toBe(0);
    expect(third.diagnostics.r2Hits).toBe(0);
    expect(third.diagnostics.memoryHits).toBeGreaterThan(0);
  });

  it("reduces supplementary context while preserving the instructions and enclosing function", async () => {
    const path = "src/format.ts";
    const diff = "diff --git a/src/format.ts b/src/format.ts\n--- a/src/format.ts\n+++ b/src/format.ts\n@@ -2 +2 @@\n-  return 0;\n+  return 1;";
    const [slice] = chunkDiffFiles(parseUnifiedDiff(diff));
    const files = {
      "AGENTS.md": "Keep the output numeric.",
      [path]: "export function format() {\n  return 1;\n}",
      "src/format.test.ts": "expect(format()).toBe(1);\n".repeat(300),
    };
    const input = { cache: newCache(fakeGitHub(files).client), headSha: "6".repeat(40), part: slice!, maxTokens: 2000 };
    const full = await buildContextPack(input);
    const reduced = await buildContextPack({ ...input, adaptiveBudget: true });
    expect(reduced.diagnostics.targetTokens).toBe(1000);
    expect(reduced.diagnostics.budgetUsed).toBeLessThan(full.diagnostics.budgetUsed);
    expect(reduced.sections.slice(0, 2)).toEqual(full.sections.slice(0, 2));
    expect(renderContextPack(reduced)).toContain("Keep the output numeric.");
    expect(renderContextPack(reduced)).toContain("return 1;");
  });

  it("strictly respects maxTokens at every budget, dropping or excerpting whole blocks only", async () => {
    const sha = "1".repeat(40);
    const cache = newCache(fakeGitHub().client);
    const full = await buildContextPack({ cache, headSha: sha, part: part(), learnedRules: RULES });
    const fullUsed = full.diagnostics.budgetUsed;
    let sawTruncation = false;
    for (const maxTokens of [1, 20, 60, 120, 200, 300, 450, 600, 800, fullUsed - 1, fullUsed, 16_000]) {
      const pack = await buildContextPack({ cache, headSha: sha, part: part(), learnedRules: RULES, maxTokens });
      const text = renderContextPack(pack);
      expect(estimateTokens(text)).toBeLessThanOrEqual(maxTokens);
      expect(pack.diagnostics.budgetUsed).toBe(estimateTokens(text));
      expect(fencesBalanced(text)).toBe(true);
      for (const section of pack.sections) for (const block of section.blocks) expect(text).toContain(block.text);
      if (pack.diagnostics.truncatedSections.length > 0) sawTruncation = true;
      if (maxTokens >= fullUsed) expect(text).toBe(renderContextPack(full));
      // Sections always render in priority order.
      const order = pack.sections.filter((s) => s.blocks.length > 0).map((s) => text.indexOf(`## ${s.title}`));
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    }
    expect(sawTruncation).toBe(true);

    const tight = await buildContextPack({ cache, headSha: sha, part: part(), learnedRules: RULES, maxTokens: 300 });
    expect(tight.diagnostics.truncatedSections.length).toBeGreaterThan(0);
    expect(tight.diagnostics.omittedBlocks).toBeGreaterThan(0);
  });

  it("excerpts an oversized enclosing function around the changed lines instead of dropping it", async () => {
    const sha = "2".repeat(40);
    const body = Array.from({ length: 400 }, (_, k) => `  const step${k} = transform${k % 7}(input, ${k});`);
    const big = ["export function bigPipeline(input: number): number {", ...body, "  return input;", "}", ""].join("\n");
    const files = { ...FILES, "src/billing/invoice.ts": big };
    const changedAt = 201;
    const diff = `diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts
--- a/src/billing/invoice.ts
+++ b/src/billing/invoice.ts
@@ -${changedAt},1 +${changedAt},1 @@
-  const old = 1;
+${big.split("\n")[changedAt - 1]}
`;
    const parts = chunkDiffFiles(parseUnifiedDiff(diff));
    const pack = await buildContextPack({ cache: newCache(fakeGitHub(files).client), headSha: sha, part: parts[0] as ReviewPart, maxTokens: 4_000 });
    const enclosing = pack.sections.find((s) => s.kind === "enclosing");
    expect(enclosing?.blocks).toHaveLength(1);
    expect(enclosing?.blocks[0]?.excerpt).toBe(true);
    const text = renderContextPack(pack);
    expect(text).toContain(`${changedAt} ${big.split("\n")[changedAt - 1]}`);
    expect(text).toMatch(/… \(lines \d+-\d+ omitted\)/);
    expect(pack.diagnostics.truncatedSections).toContain("enclosing");
    expect(pack.diagnostics.budgetUsed).toBeLessThanOrEqual(4_000);
  });
  it("shows an edited document whole, so an edit can be read against the document's other sections", async () => {
    const sha = "3".repeat(40);
    const doc = ["# Releases", "", "## Rules", "", "Close the issue after the deploy is green.", "", "## Alerts", "", "With an alert, close the issue right away.", ""].join("\n");
    const files = { ...FILES, "docs/releases.md": doc };
    const diff = `diff --git a/docs/releases.md b/docs/releases.md
--- a/docs/releases.md
+++ b/docs/releases.md
@@ -9,1 +9,1 @@
-With an alert, keep the issue open.
+With an alert, close the issue right away.
`;
    const parts = chunkDiffFiles(parseUnifiedDiff(diff));
    const pack = await buildContextPack({ cache: newCache(fakeGitHub(files).client), headSha: sha, part: parts[0] as ReviewPart });
    const enclosing = pack.sections.find((s) => s.kind === "enclosing");
    expect(enclosing?.blocks).toEqual([expect.objectContaining({ title: "document docs/releases.md", startLine: 1, endLine: 10, excerpt: false })]);
    const text = renderContextPack(pack);
    expect(text).toContain("### document `docs/releases.md` (10 lines; changed lines 9)");
    expect(text).toContain("5 Close the issue after the deploy is green.");
    expect(fencesBalanced(text)).toBe(true);
  });

  it("keeps the outline and the changed sections of a long document when the budget is short", async () => {
    const sha = "4".repeat(40);
    const lines = ["# Guide", ...Array.from({ length: 30 }, (_, k) => [`## Step ${k}`, ...Array.from({ length: 12 }, (_, j) => `Line ${j} of step ${k} explains one more detail of the procedure.`)]).flat(), ""];
    const files = { ...FILES, "docs/guide.md": lines.join("\n") };
    const at = 200;
    const diff = `diff --git a/docs/guide.md b/docs/guide.md
--- a/docs/guide.md
+++ b/docs/guide.md
@@ -${at},1 +${at},1 @@
-old text
+${lines[at - 1]}
`;
    const parts = chunkDiffFiles(parseUnifiedDiff(diff));
    const pack = await buildContextPack({ cache: newCache(fakeGitHub(files).client), headSha: sha, part: parts[0] as ReviewPart, maxTokens: 3_000 });
    const block = pack.sections.find((s) => s.kind === "enclosing")?.blocks[0];
    expect(block).toMatchObject({ title: "document docs/guide.md", excerpt: true });
    const text = renderContextPack(pack);
    expect(text).toContain(`${at} ${lines[at - 1]}`);
    expect(text).toContain("## Step 29");
    expect(pack.diagnostics.budgetUsed).toBeLessThanOrEqual(3_000);

    // Tighter still: the changed lines alone, or no document at all; never the top of the file cut to fit.
    let sawChangedOnly = false;
    for (const maxTokens of [300, 700, 1_200]) {
      const tight = await buildContextPack({ cache: newCache(fakeGitHub(files).client), headSha: sha, part: parts[0] as ReviewPart, maxTokens });
      const doc = tight.sections.find((s) => s.kind === "enclosing")?.blocks.find((b) => b.title === "document docs/guide.md");
      const rendered = renderContextPack(tight);
      expect(rendered).not.toContain("cut to fit");
      if (doc) {
        expect(rendered).toContain(`${at} ${lines[at - 1]}`);
        if (!rendered.includes("## Step 29")) sawChangedOnly = true;
      }
    }
    expect(sawChangedOnly).toBe(true);
  });

  it("finds section titles in Markdown, setext, AsciiDoc and reStructuredText", () => {
    const md = [
      "# Guide", "", "Intro text.", "", "Setext title", "============", "", "Body.", "", "---", "",
      "```ts", "# not a title", "const a = 1;", "```", "", "Prose before a rule", "***", "~~~", "x", "~~~", "",
    ];
    expect(documentHeadings(md, "docs/guide.md")).toEqual([[1, 1], [5, 6]]);
    expect(documentHeadings(["# Title", "---", "Text."], "a.md")).toEqual([[1, 1]]);
    // A fence line with an info string does not close an open block.
    expect(documentHeadings(["```", "```js", "# code", "```", "# Real"], "a.md")).toEqual([[5, 5]]);
    expect(documentHeadings(["= Book", "", "== Chapter", "", "Example", "====", "x", "===="], "a.adoc")).toEqual([[1, 1], [3, 3]]);
    expect(documentHeadings(["Title", "=====", "", "Section", "-------", "", "text", "", "~~~~"], "a.rst")).toEqual([[1, 2], [4, 5]]);
    expect(documentHeadings(["# Not a title", "Line", "===="], "notes.txt")).toEqual([]);
  });

  it("does not repeat a document the PR adds: the diff already holds all of it", async () => {
    const sha = "5".repeat(40);
    const files = { ...FILES, "docs/new.md": "# New\n\nText.\n" };
    const diff = `diff --git a/docs/new.md b/docs/new.md
new file mode 100644
--- /dev/null
+++ b/docs/new.md
@@ -0,0 +1,3 @@
+# New
+
+Text.
`;
    const parts = chunkDiffFiles(parseUnifiedDiff(diff));
    const pack = await buildContextPack({ cache: newCache(fakeGitHub(files).client), headSha: sha, part: parts[0] as ReviewPart });
    expect(pack.sections.find((s) => s.kind === "enclosing")?.blocks).toEqual([]);
  });
});
