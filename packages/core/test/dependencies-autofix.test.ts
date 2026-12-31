import { describe, expect, it } from "vitest";
import {
  AUTOFIX_COMMIT_TRAILER,
  applyLineReplacement,
  buildAutofixBranchName,
  buildAutofixCommitMessage,
  buildUnifiedDiff,
  extractDependencyChanges,
  formatGitHubSuggestion,
  isValidBranchName,
  manifestEcosystem,
  normalizeVersion,
  parseUnifiedDiff,
  redactAutofixSecrets,
  shortHash,
  validateAutofixPath,
} from "../src/index.ts";

function diffOf(path: string, header: string, body: string[], status: "modified" | "added" = "modified"): string {
  return [
    `diff --git a/${path} b/${path}`,
    ...(status === "added" ? ["new file mode 100644", "--- /dev/null"] : [`--- a/${path}`]),
    `+++ b/${path}`,
    header,
    ...body,
    "",
  ].join("\n");
}

describe("extractDependencyChanges", () => {
  it("reads added and bumped npm dependencies from package.json sections", () => {
    const diff = diffOf("apps/web/package.json", "@@ -10,9 +10,10 @@", [
      '   "version": "1.0.0",',
      '   "dependencies": {',
      '-    "lodash": "^4.17.15",',
      '+    "lodash": "^4.17.20",',
      '+    "@scope/widget": "~2.3.0",',
      '     "react": "^19.0.0"',
      "   },",
      '   "devDependencies": {',
      '+    "vitest": "4.1.12",',
      '+    "local-thing": "workspace:*"',
      "   },",
      '   "scripts": {',
      '+    "test": "vitest run"',
      "   }",
    ]);
    const deps = extractDependencyChanges(parseUnifiedDiff(diff));
    expect(deps.map((d) => [d.name, d.version, d.change, d.section])).toEqual([
      ["lodash", "4.17.20", "updated", "dependencies"],
      ["@scope/widget", "2.3.0", "added", "dependencies"],
      ["vitest", "4.1.12", "added", "devDependencies"],
    ]);
    expect(deps[0]).toMatchObject({ ecosystem: "npm", previousVersion: "4.17.15", path: "apps/web/package.json", line: 12, spec: "^4.17.20" });
    expect(deps[1]?.line).toBe(13);
  });

  it("keeps pins in a hunk that starts inside an unknown section but skips manifest fields", () => {
    const diff = diffOf("package.json", "@@ -20,3 +20,5 @@", ['     "express": "^4.18.0",', '+    "minimist": "1.2.5",', '+    "version": "2.0.0",', '     "zod": "^3.0.0"']);
    expect(extractDependencyChanges(parseUnifiedDiff(diff)).map((d) => `${d.name}@${d.version}`)).toEqual(["minimist@1.2.5"]);
  });

  it("reads PEP 621 arrays and Poetry tables from pyproject.toml", () => {
    const diff = diffOf("pyproject.toml", "@@ -1,12 +1,16 @@", [
      " [project]",
      ' name = "svc"',
      ' requires-python = ">=3.11"',
      " dependencies = [",
      '-  "requests>=2.25.0",',
      '+  "requests>=2.31.0",',
      '+  "jinja2[i18n]==2.4.1 ; python_version >= \'3.8\'",',
      '+  "unpinned",',
      " ]",
      " [tool.poetry.dependencies]",
      '+python = "^3.11"',
      '+django = "^4.2.1"',
      '+pydantic = { version = "1.10.2", extras = ["email"] }',
      '+internal = { path = "../internal" }',
    ]);
    const deps = extractDependencyChanges(parseUnifiedDiff(diff));
    expect(deps.map((d) => [d.ecosystem, d.name, d.version, d.change])).toEqual([
      ["PyPI", "requests", "2.31.0", "updated"],
      ["PyPI", "jinja2", "2.4.1", "added"],
      ["PyPI", "django", "4.2.1", "added"],
      ["PyPI", "pydantic", "1.10.2", "added"],
    ]);
    expect(deps[0]?.previousVersion).toBe("2.25.0");
  });

  it("reads go.mod require lines and blocks, skipping replace directives and the go version", () => {
    const diff = diffOf("services/api/go.mod", "@@ -1,8 +1,11 @@", [
      " module example.com/api",
      "-go 1.21",
      "+go 1.22",
      "+require github.com/single/dep v0.3.1",
      " require (",
      "-\tgolang.org/x/net v0.17.0",
      "+\tgolang.org/x/net v0.23.0",
      "+\tgithub.com/gin-gonic/gin v1.9.0 // indirect",
      " )",
      "+replace github.com/old/thing => github.com/new/thing v1.0.0",
    ]);
    const deps = extractDependencyChanges(parseUnifiedDiff(diff));
    expect(deps.map((d) => [d.ecosystem, d.name, d.version, d.change])).toEqual([
      ["Go", "github.com/single/dep", "0.3.1", "added"],
      ["Go", "golang.org/x/net", "0.23.0", "updated"],
      ["Go", "github.com/gin-gonic/gin", "1.9.0", "added"],
    ]);
    expect(deps[1]).toMatchObject({ spec: "v0.23.0", previousVersion: "0.17.0" });
  });

  it("reads Cargo.toml dependency tables, inline tables and [dependencies.<name>] tables", () => {
    const diff = diffOf(
      "Cargo.toml",
      "@@ -0,0 +1,14 @@",
      [
        "+[package]",
        '+name = "cli"',
        '+version = "0.1.0"',
        "+[dependencies]",
        '+serde = "1.0.130"',
        '+tokio = { version = "1.28.0", features = ["full"] }',
        '+local = { path = "../local" }',
        "+[dev-dependencies]",
        '+insta = "=1.29.0"',
        "+[dependencies.smallvec]",
        '+version = "1.6.0"',
        "+features = []",
        "+[target.'cfg(unix)'.dependencies]",
        '+nix = "0.26"',
      ],
      "added",
    );
    const deps = extractDependencyChanges(parseUnifiedDiff(diff));
    expect(deps.map((d) => [d.ecosystem, d.name, d.version, d.section])).toEqual([
      ["crates.io", "serde", "1.0.130", "dependencies"],
      ["crates.io", "tokio", "1.28.0", "dependencies"],
      ["crates.io", "insta", "1.29.0", "dev-dependencies"],
      ["crates.io", "smallvec", "1.6.0", "dependencies"],
      ["crates.io", "nix", "0.26", "dependencies"],
    ]);
  });

  it("reads go.mod pins of a hunk that starts inside a block", () => {
    const pins = (header: string, body: string[]) =>
      extractDependencyChanges(parseUnifiedDiff(diffOf("go.mod", header, body))).map((d) => `${d.name}@${d.version}<${d.previousVersion ?? ""}`);
    const bump = [" \tgithub.com/a/a v1.0.0", "-\tgolang.org/x/net v0.10.0", "+\tgolang.org/x/net v0.17.0 // indirect", " \tgithub.com/a/b v1.0.0"];
    expect(pins("@@ -10,3 +10,3 @@ require (", bump)).toEqual(["golang.org/x/net@0.17.0<0.10.0"]);
    expect(pins("@@ -10,3 +10,3 @@", bump)).toEqual(["golang.org/x/net@0.17.0<0.10.0"]);
    // Blocks and directives that list versions without requiring them.
    expect(pins("@@ -10,3 +10,3 @@ exclude (", bump)).toEqual([]);
    expect(pins("@@ -10,3 +10,3 @@ replace (", ["+\tgithub.com/a/a v1.0.0 => github.com/b/a v1.0.1"])).toEqual([]);
    expect(pins("@@ -30,4 +30,8 @@ require (", [" \tgithub.com/a/a v1.0.0", " )", "+require github.com/a/one v1.2.3", "+exclude github.com/a/two v1.0.0", "+retract v1.0.1", "+replace github.com/a/a => github.com/b/a v1.0.1", "+go 1.24", "+\tgithub.com/a/loose v1.0.0"])).toEqual(["github.com/a/one@1.2.3<"]);
    expect(pins("@@ -40,1 +40,2 @@ require (", ["+require github.com/a/after v1.2.3"])).toEqual(["github.com/a/after@1.2.3<"]);
  });

  it("reads PEP 508 ranges in any order, with parentheses and comments", () => {
    const body = [" [project]", " dependencies = [", '-  "urllib3<3,>=1.26.0",', '+  "urllib3<3,>=1.26.5",', '+  "requests (>=2.32.3,<3.0.0)",', '+  "jinja2>=3.1", # templates', '+  "django!=4.0,>=3.2"  # not 4.0', '+  "httpx[http2] (==0.27.0) ; python_version >= \'3.9\'",', '+  "capped<2",', " ]"];
    const deps = extractDependencyChanges(parseUnifiedDiff(diffOf("pyproject.toml", "@@ -1,4 +1,8 @@", body)));
    expect(deps.map((d) => [d.name, d.version, d.previousVersion])).toEqual([
      ["urllib3", "1.26.5", "1.26.0"], ["requests", "2.32.3", undefined], ["jinja2", "3.1", undefined], ["django", "3.2", undefined], ["httpx", "0.27.0", undefined],
    ]);
  });

  it("ignores non-manifests, vendored manifests and deleted files", () => {
    expect(manifestEcosystem("node_modules/x/package.json")).toBeNull();
    expect(manifestEcosystem("src/package.ts")).toBeNull();
    expect(manifestEcosystem("crates/a/Cargo.toml")).toBe("crates.io");
    const deleted = ["diff --git a/go.mod b/go.mod", "deleted file mode 100644", "--- a/go.mod", "+++ /dev/null", "@@ -1 +0,0 @@", "-require a.b/c v1.0.0", ""].join("\n");
    expect(extractDependencyChanges(parseUnifiedDiff(deleted))).toEqual([]);
  });

  it("normalizes version specs to the version a range starts at", () => {
    expect(normalizeVersion("npm", "^1.2.3")).toBe("1.2.3");
    expect(normalizeVersion("npm", ">=1.2.0 <2")).toBe("1.2.0");
    expect(normalizeVersion("npm", "1.x")).toBe("1");
    expect(normalizeVersion("npm", "latest")).toBeNull();
    expect(normalizeVersion("npm", "git+https://github.com/a/b")).toBeNull();
    expect(normalizeVersion("PyPI", "~=2.31,<3")).toBe("2.31");
    expect(normalizeVersion("PyPI", "<3,>=1.26.0")).toBe("1.26.0");
    expect(normalizeVersion("PyPI", "!=4.0,>=3.2")).toBe("3.2");
    expect(normalizeVersion("PyPI", ">=1.0,==1.4.2")).toBe("1.4.2");
    expect(normalizeVersion("PyPI", "(>=2.32.3,<3.0.0)")).toBe("2.32.3");
    expect(normalizeVersion("PyPI", "<=2.0")).toBe("2.0");
    expect(normalizeVersion("PyPI", "<3,!=1.5")).toBeNull();
    expect(normalizeVersion("crates.io", "<2, >=1.4")).toBe("1.4");
    expect(normalizeVersion("Go", "v1.4.0-rc.1")).toBe("1.4.0-rc.1");
  });
});

describe("validateAutofixPath", () => {
  it.each([
    [".git/config", "vcs_metadata"],
    ["src/.git/hooks/pre-commit", "vcs_metadata"],
    ["sub/.GIT./HEAD", "vcs_metadata"],
    [".hg/hgrc", "vcs_metadata"],
    [".svn/entries", "vcs_metadata"],
    ["../outside.ts", "traversal"],
    ["src/../../etc/passwd", "traversal"],
    ["/etc/passwd", "absolute"],
    ["C:/Windows/win.ini", "absolute"],
    ["~/.ssh/config", "absolute"],
    ["src\\evil.ts", "backslash"],
    ["src/a\0.ts", "nul_byte"],
    ["src/a\n.ts", "control_character"],
    ["", "empty"],
    ["./", "empty"],
    [".github/workflows/ci.yml", "workflow"],
    [".GitHub/Workflows/deploy.yaml", "workflow"],
    [".env", "secret_file"],
    ["config/.env.production", "secret_file"],
    ["deploy/server.pem", "secret_file"],
    ["home/.npmrc", "secret_file"],
    ["keys/id_ed25519", "secret_file"],
  ])("rejects %j (%s)", (path, reason) => {
    const check = validateAutofixPath(path);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toBe(reason);
  });

  it("accepts and normalizes ordinary source paths", () => {
    expect(validateAutofixPath("src/cart/total.ts")).toEqual({ ok: true, path: "src/cart/total.ts" });
    expect(validateAutofixPath("./src//cart/./total.ts")).toEqual({ ok: true, path: "src/cart/total.ts" });
    expect(validateAutofixPath(".github/CODEOWNERS").ok).toBe(true);
    expect(validateAutofixPath("docs/env.md").ok).toBe(true);
  });

  it("allows workflows only when explicitly enabled", () => {
    expect(validateAutofixPath(".github/workflows/ci.yml", { allowWorkflows: true })).toEqual({ ok: true, path: ".github/workflows/ci.yml" });
  });
});

describe("autofix branches and commits", () => {
  it("builds deterministic, git-legal fix branch names", () => {
    const a = buildAutofixBranchName(42, "finding-1@abc123");
    expect(a).toMatch(/^prunae\/fix-pr-42-[0-9a-f]{8}$/);
    expect(buildAutofixBranchName(42, "finding-1@abc123")).toBe(a);
    expect(buildAutofixBranchName(42, "finding-2@abc123")).not.toBe(a);
    expect(isValidBranchName(a)).toBe(true);
    expect(shortHash("")).toBe("811c9dc5");
    expect(() => buildAutofixBranchName(0, "x")).toThrow(RangeError);
  });

  it("validates git ref rules", () => {
    for (const bad of ["a..b", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[", "a\\b", "/a", "a/", "a//b", ".a", "a/.b", "a.lock", "a.", "@", "a@{1}", "-a"]) {
      expect(isValidBranchName(bad), bad).toBe(false);
    }
    expect(isValidBranchName("prunae/fix-pr-1-deadbeef")).toBe(true);
  });

  it("ends commit messages with the Prunae-Autofix trailer", () => {
    const message = buildAutofixCommitMessage({ title: "Clamp discount at zero", prNumber: 7, trailers: { "Prunae-Finding": "f1" } });
    expect(message.startsWith("fix: Clamp discount at zero\n\n")).toBe(true);
    expect(message.trimEnd().split("\n").slice(-2)).toEqual([AUTOFIX_COMMIT_TRAILER, "Prunae-Finding: f1"]);
  });
});

describe("redactAutofixSecrets", () => {
  it("redacts provider tokens, private keys, URL passwords and secret assignments", () => {
    const text = [
      'const token = "ghp_0123456789abcdefghijABCDEFGHIJ012345";',
      "const aws = 'AKIAIOSFODNN7ABCDEFG';",
      'const db = "postgres://app:s3cr3tPass@db.internal:5432/app";',
      'const config = { apiKey: "Zx9fQ2mL7pR4tV8w" };',
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "const fromEnv = process.env.API_KEY;",
      'const password = "${DB_PASSWORD}";',
    ].join("\n");
    const { text: out, redactions } = redactAutofixSecrets(text);
    expect(redactions).toBe(5);
    expect(out).not.toContain("ghp_0123456789");
    expect(out).not.toContain("AKIAIOSFODNN7ABCDEFG");
    expect(out).not.toContain("s3cr3tPass");
    expect(out).toContain("postgres://app:[REDACTED]@db.internal:5432/app");
    expect(out).not.toContain("Zx9fQ2mL7pR4tV8w");
    expect(out).not.toContain("MIIEowIBAAKCAQEA");
    expect(out).toContain("process.env.API_KEY");
    expect(out).toContain("${DB_PASSWORD}");
  });

  it("leaves clean code untouched", () => {
    const code = "export function total(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0);\n}\n";
    expect(redactAutofixSecrets(code)).toEqual({ text: code, redactions: 0 });
  });
});

describe("patches and suggestions", () => {
  it("keeps every line ending, also in files that mix them", () => {
    expect(applyLineReplacement("a\r\nb\r\nc\r\n", 2, 2, "x\ny")).toBe("a\r\nx\r\ny\r\nc\r\n");
    expect(applyLineReplacement("a\nb\r\nc\nd\r\n", 2, 3, "x\ny\nz")).toBe("a\nx\r\ny\nz\nd\r\n");
    expect(applyLineReplacement("a\nb\r\nc\n", 2, 2, "")).toBe("a\nc\n");
    expect(applyLineReplacement("a\r\nb", 2, 2, "x\r\ny")).toBe("a\r\nx\r\ny");
    expect(applyLineReplacement("a\r\nb", 2, 2, "")).toBe("a");
    expect(applyLineReplacement("a\r\nb\r\n", 2, 2, "b")).toBe("a\r\nb\r\n");
  });

  const original = ["export function applyDiscount(amount: number, pct: number): number {", "  return amount - amount * pct;", "}", ""].join("\n");

  it("replaces a line range and renders a minimal unified diff", () => {
    const updated = applyLineReplacement(original, 2, 2, "  return Math.max(0, amount - amount * pct);");
    expect(updated).toBe(original.replace("return amount", "return Math.max(0, amount").replace("* pct;", "* pct);"));
    const diff = buildUnifiedDiff("src/discount.ts", original, updated);
    expect(diff).toBe(
      [
        "diff --git a/src/discount.ts b/src/discount.ts",
        "--- a/src/discount.ts",
        "+++ b/src/discount.ts",
        "@@ -1,3 +1,3 @@",
        " export function applyDiscount(amount: number, pct: number): number {",
        "-  return amount - amount * pct;",
        "+  return Math.max(0, amount - amount * pct);",
        " }",
        "",
      ].join("\n"),
    );
    expect(buildUnifiedDiff("src/discount.ts", original, original)).toBe("");
  });

  it("splits distant changes into separate hunks", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const changed = [...lines];
    changed[1] = "LINE 2";
    changed[27] = "LINE 28";
    const diff = buildUnifiedDiff("f.txt", `${lines.join("\n")}\n`, `${changed.join("\n")}\n`, { context: 2 });
    expect(diff.match(/^@@ /gm)).toHaveLength(2);
    expect(diff).toContain("@@ -1,4 +1,4 @@");
    expect(diff).toContain("@@ -26,5 +26,5 @@");
  });

  it("marks a missing final newline on the side that lacks it", () => {
    const hunk = (a: string, b: string) => buildUnifiedDiff("f.txt", a, b).split("\n").slice(3).join("\n");
    const mark = "\\ No newline at end of file\n";
    expect(hunk("a\nb", "a\nb\nc")).toBe(`@@ -1,2 +1,3 @@\n a\n-b\n${mark}+b\n+c\n${mark}`);
    expect(hunk("a\nb", "x\na\nb\n")).toBe(`@@ -1,2 +1,3 @@\n+x\n a\n-b\n${mark}+b\n`);
    expect(hunk("a\nb", "x\nb")).toBe(`@@ -1,2 +1,2 @@\n-a\n+x\n b\n${mark}`);
    expect(hunk("a\nb", "a\nb\n")).toBe(`@@ -1,2 +1,2 @@\n a\n-b\n${mark}+b\n`);
    expect(hunk("", "a")).toBe(`@@ -0,0 +1,1 @@\n+a\n${mark}`);
    expect(buildUnifiedDiff("f.txt", "a\nb", "a\nb")).toBe("");
  });

  it("rejects ranges outside the file", () => {
    expect(() => applyLineReplacement(original, 0, 1, "x")).toThrow(RangeError);
    expect(() => applyLineReplacement(original, 2, 9, "x")).toThrow(RangeError);
  });

  it("formats GitHub suggestion blocks with a safe fence", () => {
    expect(formatGitHubSuggestion("a()")).toBe("```suggestion\na()\n```");
    expect(formatGitHubSuggestion("x = ```y```")).toBe("````suggestion\nx = ```y```\n````");
    expect(formatGitHubSuggestion("")).toBe("```suggestion\n```");
  });
});
