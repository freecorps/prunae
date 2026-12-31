import { describe, expect, it } from "vitest";
import {
  buildBlastRadius,
  formatReviewSummary,
  computeVerdict,
  maskSecret,
  mermaidLabel,
  parseUnifiedDiff,
  redactAutofixSecrets,
  renderBlastRadiusWalkthrough,
  renderChangedFilesTable,
  renderMermaidFlowchart,
  scanDiffForSecrets,
  verdictTitle,
  type DiffFile,
  type DiffLine,
} from "../src/index.ts";
import { addedLinesFile, newFile } from "./helpers.ts";

// Credential shapes are assembled at runtime so no literal secret-looking string is committed.
const j = (...parts: string[]) => parts.join("");
const SECRETS = {
  aws: j("AK", "IA", "Q7RZ2M4XK9TB3WNP"),
  github: j("gh", "p_", "R8vKq2LmZ9xT4bWn7YcH3jDf6GpS1aEu5NkV"),
  githubPat: j("github", "_pat_", "11ABCDEFG0", "Rz7Qm2Kx9Lp4Wv8Tn3Yb6Hc1Jd5Fs0Ge_Ua9Ib2Oc7Pd4Qe1Rf6Sg3Th8Ui5"),
  openai: j("sk-", "proj-", "Hq7Lr2Vz9Kx4Mw8Pn3Tb6Yc1Jd5Fs0Ga"),
  anthropic: j("sk-", "ant-", "api03-Zr8Qm2Kx9Lp4Wv7Tn3Yb6Hc1Jd5Fs0G"),
  stripe: j("sk", "_live_", "51Hq7Lr2Vz9Kx4Mw8Pn3Tb6Yc"),
  slack: j("xo", "xb-", "918273645012-4kPq9ZrT2vLmX8bN"),
  pem: j("-----BEGIN ", "RSA PRIVATE KEY", "-----"),
  dbUrl: j("postgres://", "billing:", "Vq8rZ2kLm9Tx4Wn7", "@db.prod.internal:5432/billing"),
};

function fileWith(path: string, added: string[], removed: string[] = [], context: string[] = []): DiffFile {
  const lines: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  for (const c of context) lines.push({ kind: "context", content: c, oldLine: oldLine++, newLine: newLine++ });
  for (const r of removed) lines.push({ kind: "del", content: r, oldLine: oldLine++, newLine: null });
  for (const a of added) lines.push({ kind: "add", content: a, oldLine: null, newLine: newLine++ });
  return {
    oldPath: path,
    newPath: path,
    status: "modified",
    isBinary: false,
    additions: added.length,
    deletions: removed.length,
    hunks: [{ header: "@@", oldStart: 1, oldCount: oldLine - 1, newStart: 1, newCount: newLine - 1, lines }],
  };
}

describe("scanDiffForSecrets", () => {
  it("catches every high-confidence credential shape on added lines, as critical proven security findings", () => {
    const file = fileWith("src/config.ts", [
      `const awsKey = "${SECRETS.aws}";`,
      `const gh = "${SECRETS.github}";`,
      `const pat = "${SECRETS.githubPat}";`,
      `const openai = "${SECRETS.openai}";`,
      `const anthropic = "${SECRETS.anthropic}";`,
      `const stripe = "${SECRETS.stripe}";`,
      `const slack = "${SECRETS.slack}";`,
      `const key = \`${SECRETS.pem}`,
      `const db = "${SECRETS.dbUrl}";`,
    ]);
    const found = scanDiffForSecrets([file]);
    expect(found.map((f) => [f.ruleId, f.line])).toEqual([
      ["aws_access_key", 1],
      ["github_token", 2],
      ["github_token", 3],
      ["llm_api_key", 4],
      ["llm_api_key", 5],
      ["stripe_live_key", 6],
      ["slack_token", 7],
      ["private_key", 8],
      ["database_url", 9],
    ]);
    for (const f of found) {
      expect(f).toMatchObject({ path: "src/config.ts", severity: "critical", category: "security", confidence: 0.99, critiqueGrade: "proven" });
    }
  });

  it("never echoes the raw secret: only the public prefix and a fixed mask", () => {
    const file = fileWith("src/config.ts", Object.values(SECRETS).map((s, i) => `const k${i} = "${s}";`));
    const found = scanDiffForSecrets([file]);
    expect(found.length).toBe(Object.keys(SECRETS).length);
    const text = JSON.stringify(found);
    for (const [name, secret] of Object.entries(SECRETS)) {
      if (name === "pem") continue; // the PEM header is not itself a secret
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain("Vq8rZ2kLm9Tx4Wn7"); // the database password
    expect(found.find((f) => f.ruleId === "aws_access_key")?.masked).toBe("AKIA****...****");
    expect(found.find((f) => f.ruleId === "github_token")?.masked).toBe("ghp_****...****");
    expect(found.find((f) => f.ruleId === "database_url")?.masked).toBe("postgres://billing:****@db.prod.internal:5432");
    expect(found[1]?.body).toContain("`ghp_****...****`");
    expect(maskSecret("sk-proj-")).toBe("sk-proj-****...****");
  });

  it("catches connection strings with no user or a URL-encoded password, never templates", () => {
    const url = (scheme: string, user: string, password: string) => `url = "${j(scheme, "://", user, ":", password, "@cache.prod.internal:6379/0")}"`;
    const leaks = [url("redis", "", "Vq8rZ2kLm9Tx4Wn7"), url("rediss", "", "Vq8rZ2%21Lm9Tx"), url("postgres", "app", "Vq8r%40Z2kLm9Tx")];
    const found = scanDiffForSecrets([fileWith("src/settings.ts", leaks)]);
    expect(found.map((f) => [f.ruleId, f.line])).toEqual([["database_url", 1], ["database_url", 2], ["database_url", 3]]);
    expect(found[0]!.masked).toBe("redis://:****@cache.prod.internal:6379/0".replace("/0", ""));
    expect(JSON.stringify(found)).not.toContain("Vq8r");
    for (const leak of leaks) expect(redactAutofixSecrets(leak).text).not.toContain("Vq8r");
    const templates = ["%s", "%(password)s", "%PASSWORD%", "${X}", "${REDIS_PASSWORD}", "<password>", "{{ pass }}".replace(/ /g, ""), "{password}"];
    expect(scanDiffForSecrets([fileWith("src/settings.ts", templates.flatMap((t) => [url("redis", "", t), url("postgres", "app", t)]))])).toEqual([]);
  });

  it("ignores placeholders, fakes and templated passwords", () => {
    const file = fileWith("src/settings.ts", [
      `const aws = "${j("AK", "IA", "IOSFODNN7EXAMPLE")}";`,
      `const DUMMY_TOKEN = "${SECRETS.github}";`,
      `const TEST_KEY = "${SECRETS.openai}";`,
      `const hook = "whsec_test_${SECRETS.stripe}";`,
      `const gh = "${j("gh", "p_", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")}";`,
      `const slack = "${j("xo", "xb-", "000000000000-000000000000")}";`,
      `const redacted = "<REDACTED> ${SECRETS.github}";`,
      `const db1 = "${j("postgres://", "app:", "${DB_PASSWORD}", "@db.prod.internal/app")}";`,
      `const db2 = "${j("postgres://", "postgres:", "postgres", "@localhost:5432/app")}";`,
      `const db3 = "${j("mysql://", "root:", "Hq7Lr2Vz9Kx4", "@localhost/app")}";`,
      `const stripe = "${j("sk", "_live_", "aaaaaaaaaaaaaaaaaaaaaaaa")}";`,
      `const low = "${j("gh", "p_", "abababababababababababababababababab")}";`,
    ]);
    expect(scanDiffForSecrets([file])).toEqual([]);
  });

  it("ignores deleted and context lines, binary and deleted files, and test / fixture paths by default", () => {
    const removed = fileWith("src/config.ts", ["const ok = 1;"], [`const gh = "${SECRETS.github}";`], [`// ${SECRETS.aws}`]);
    expect(scanDiffForSecrets([removed])).toEqual([]);

    const binary = { ...fileWith("assets/key.bin", [SECRETS.pem]), isBinary: true };
    const deleted = { ...fileWith("src/old.ts", [SECRETS.pem]), status: "deleted" as const };
    expect(scanDiffForSecrets([binary, deleted])).toEqual([]);

    const testFile = fileWith("src/config.test.ts", [`const gh = "${SECRETS.github}";`]);
    const fixture = fileWith("test/fixtures/keys.pem", [SECRETS.pem]);
    const sample = fileWith(".env.example", [`STRIPE=${SECRETS.stripe}`]);
    expect(scanDiffForSecrets([testFile, fixture, sample])).toEqual([]);
    expect(scanDiffForSecrets([testFile], { includeTestFiles: true }).map((f) => f.ruleId)).toEqual(["github_token"]);
  });

  it("scans a parsed unified diff on head-side line numbers, one finding per rule per line, capped", () => {
    const diff = [
      "diff --git a/src/deploy.ts b/src/deploy.ts",
      "--- a/src/deploy.ts",
      "+++ b/src/deploy.ts",
      "@@ -10,2 +10,3 @@",
      " export const region = 'eu';",
      `-export const token = process.env.GH_TOKEN;`,
      `+export const token = "${SECRETS.github}" || "${SECRETS.github}";`,
      `+export const backup = "${SECRETS.aws}";`,
      " export default token;",
      "",
    ].join("\n");
    const found = scanDiffForSecrets(parseUnifiedDiff(diff));
    expect(found.map((f) => [f.ruleId, f.line])).toEqual([
      ["github_token", 11],
      ["aws_access_key", 12],
    ]);
    expect(scanDiffForSecrets(parseUnifiedDiff(diff), { maxFindings: 1 })).toHaveLength(1);
  });

  it("is fast on large diffs", () => {
    const big = newFile("src/big.ts", 20_000, (i) => `export const value${i} = compute(${i}, "row-${i}") + offset;`);
    const started = performance.now();
    expect(scanDiffForSecrets([big])).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

// ---------------------------------------------------------------------------------------------------------------

const NODE_LINE = /^ {2}n\d+\["[^"[\]`<>|{}()#;&\\]*"\]$/;
const EDGE_LINE = /^ {2}n\d+ --> n\d+$/;
const CLASS_LINE = /^ {2}(?:classDef \w+ [\w:#,]+|class n\d+(?:,n\d+)* \w+)$/;

/** Every line of the diagram is one of the shapes the renderer emits: nothing from the diff leaks unquoted. */
function expectSafeMermaid(source: string): void {
  const [first, ...rest] = source.split("\n");
  expect(first).toBe("flowchart LR");
  for (const line of rest) {
    expect(NODE_LINE.test(line) || EDGE_LINE.test(line) || CLASS_LINE.test(line), `unsafe Mermaid line: ${line}`).toBe(true);
  }
}

describe("blast-radius walkthrough", () => {
  it("draws changed files with their internal import edges and a changed-files table", () => {
    const files = [
      addedLinesFile("src/billing/invoice.ts", 1, 3),
      addedLinesFile("src/billing/tax.ts", 1, 1),
      newFile("src/api/routes.ts", 2),
    ];
    const imports = { "src/billing/invoice.ts": ["src/billing/tax.ts", "src/billing/log.ts"], "src/api/routes.ts": ["src/billing/invoice.ts"] };
    const radius = buildBlastRadius(files, { imports });
    expect(radius.granularity).toBe("file");
    expect(radius.nodes.map((n) => [n.id, n.label])).toEqual([
      ["n0", "api/routes.ts"],
      ["n1", "billing/invoice.ts"],
      ["n2", "billing/tax.ts"],
    ]);
    // Imports of unchanged files (log.ts) are dropped.
    expect(radius.edges).toEqual([
      ["n0", "n1"],
      ["n1", "n2"],
    ]);
    const mermaid = renderMermaidFlowchart(radius);
    expectSafeMermaid(mermaid);
    expect(mermaid).toContain('n1["billing/invoice.ts +3/-0"]');
    expect(mermaid).toContain("class n0 added");

    const section = renderBlastRadiusWalkthrough(files, { imports });
    expect(section).toContain("### Blast radius");
    expect(section).toContain("```mermaid\nflowchart LR");
    expect(section).toContain("| `src/billing/invoice.ts` | +3/-0 | modified |");
    expect(section).toContain("<summary>3 changed files · +6/-0</summary>");
  });

  it("is empty for fewer than two files", () => {
    expect(renderBlastRadiusWalkthrough([addedLinesFile("src/a.ts", 1, 1)])).toBe("");
    expect(renderBlastRadiusWalkthrough([])).toBe("");
  });

  it("quotes hostile file names so the diagram never breaks Mermaid", () => {
    const hostile = [
      'src/"quoted"/a].ts',
      "src/[brackets]/b{c}.ts",
      "src/pipes|and`ticks`/d.ts",
      "src/<script>alert(1)</script>.ts",
      "src/semi;colon#hash&amp/e\\f.ts",
      "src/ünïcødé/文件.ts",
    ];
    const files = hostile.map((p) => addedLinesFile(p, 1, 1));
    const imports = { [hostile[0]!]: [hostile[1]!], [hostile[2]!]: [hostile[3]!] };
    const mermaid = renderMermaidFlowchart(buildBlastRadius(files, { imports }));
    expectSafeMermaid(mermaid);
    expect(mermaid.match(/-->/g)).toHaveLength(2);
    expect(mermaidLabel('a"b[c]')).toBe("a_b_c_");
    expect(mermaidLabel("x".repeat(100)).length).toBeLessThanOrEqual(48);

    const table = renderChangedFilesTable(files);
    expect(table).toContain("pipes\\|and'ticks'");
  });

  it("caps the diagram at 12 nodes: folds into directories, then into one 'more files' node", () => {
    const many: DiffFile[] = [];
    for (let d = 0; d < 20; d += 1) for (let f = 0; f < 2; f += 1) many.push(addedLinesFile(`src/mod${d}/file${f}.ts`, 1, d + 1));
    const imports: Record<string, string[]> = {};
    for (let d = 1; d < 20; d += 1) imports[`src/mod${d}/file0.ts`] = [`src/mod${d - 1}/file1.ts`];
    const radius = buildBlastRadius(many, { imports });
    expect(radius.granularity).toBe("directory");
    expect(radius.nodes).toHaveLength(12);
    expect(radius.nodes.reduce((n, node) => n + node.paths.length, 0)).toBe(40);
    expect(radius.nodes[11]?.label).toBe("18 more files");
    expect(radius.nodes[0]?.label).toBe("src/mod19/ (2 files)");
    const mermaid = renderMermaidFlowchart(radius);
    expectSafeMermaid(mermaid);
    expect(mermaid.split("\n").filter((l) => NODE_LINE.test(l))).toHaveLength(12);

    // Few directories: grouped by directory, no overflow node.
    const grouped = buildBlastRadius(
      Array.from({ length: 15 }, (_, i) => addedLinesFile(`pkg${i % 3}/f${i}.ts`, 1, 1)),
      { maxNodes: 12 },
    );
    expect(grouped.nodes.map((n) => n.label)).toEqual(["pkg0/ (5 files)", "pkg1/ (5 files)", "pkg2/ (5 files)"]);

    const capped = buildBlastRadius(many, { maxNodes: 4, maxEdges: 2, imports });
    expect(capped.nodes).toHaveLength(4);
    expect(capped.edges.length).toBeLessThanOrEqual(2);
    expect(renderChangedFilesTable(many, 5)).toContain("| …and 35 more | | |");
  });

  it("is embedded in the review summary with the carried-forward findings and the incremental scope", () => {
    const files = [addedLinesFile("src/a.ts", 1, 1), addedLinesFile("src/b.ts", 1, 1)];
    const verdict = computeVerdict({ findings: [], filesSkipped: 0, carriedForward: [{ severity: "high" }, { severity: "low" }] });
    expect(verdict).toMatchObject({ verdict: "request_changes", blocking: 1, total: 0, carried: 2, carriedBlocking: 1 });
    expect(verdictTitle(verdict)).toBe("Changes requested · 2 still open from earlier rounds");
    expect(computeVerdict({ findings: [], filesSkipped: 0, carriedForward: [{ severity: "low" }] }).verdict).toBe("comment");

    const text = formatReviewSummary({
      verdict,
      filesChanged: 2,
      filesReviewed: 2,
      filesSkipped: 0,
      inlineCount: 0,
      incremental: { fromSha: "aaaaaaa1111111", toSha: "bbbbbbb2222222" },
      blastRadius: renderBlastRadiusWalkthrough(files),
      carriedForward: [{ severity: "high", path: "src/a.ts", line: 3, title: "Token is logged" }],
    });
    expect(text).toContain("**Scope:** incremental — only the commits pushed since `aaaaaaa` (last reviewed) up to `bbbbbbb`");
    expect(text).toContain("**Findings:** none new");
    expect(text).toContain("<summary>Change map and files</summary>\n\n### Blast radius");
    expect(text.indexOf("### Carried-forward")).toBeLessThan(text.indexOf("<summary>Change map"));
    expect(text).toContain("### Carried-forward open findings from earlier rounds\n\n- **🔴 High** `src/a.ts:3` — Token is logged");
  });
});
