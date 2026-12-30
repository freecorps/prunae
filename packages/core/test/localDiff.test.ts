import { describe, expect, it } from "vitest";
import { applyFileDiff, checkLocalDiff, isSafeRepoPath, LOCAL_DIFF_MAX_BYTES, parseLocalDiff, parseUnifiedDiff, scanDiffForSecrets } from "../src/index.ts";

const diffOf = (path: string, hunk: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunk}`;
const SMALL = diffOf("src/a.ts", "@@ -1,2 +1,2 @@\n one\n-two\n+2\n");
// Assembled at runtime so no secret-looking literal is committed.
const TOKEN = ["gh", "p_", "R8vKq2LmZ9xT4bWn7YcH3jDf6GpS1aEu5NkV"].join("");
const code = (diff: string) => {
  const result = checkLocalDiff(diff);
  return result.ok ? "ok" : result.code;
};

describe("checkLocalDiff", () => {
  it("accepts a git diff, spaces in paths included", () => {
    expect(code(SMALL)).toBe("ok");
    const spaced = "diff --git a/my dir/a b.ts b/my dir/a b.ts\n--- a/my dir/a b.ts\t\n+++ b/my dir/a b.ts\t\n@@ -1 +1 @@\n-a\n+b\n";
    const result = checkLocalDiff(spaced);
    expect(result.ok && result.files[0]!.newPath).toBe("my dir/a b.ts");
  });

  it("accepts a migration over 300 files while retaining a file bound", () => {
    const files = Array.from({ length: 3001 }, (_, i) => diffOf(i + ".ts", "@@ -1 +1 @@\n-a\n+b\n"));
    expect(code(files.slice(0, 353).join(""))).toBe("ok");
    expect(code(files.join(""))).toBe("too_large");
  });

  it("refuses empty, foreign, oversized and cut-short input", () => {
    expect(code(" \n")).toBe("empty_diff");
    expect(code("hello")).toBe("invalid_diff");
    expect(code(diffOf("a.ts", `@@ -0,0 +1 @@\n+${"x".repeat(LOCAL_DIFF_MAX_BYTES)}\n`))).toBe("too_large");
    expect(code(SMALL.replace("+2\n", ""))).toBe("invalid_diff");
    expect(code(SMALL + SMALL)).toBe("invalid_diff");
    expect(code(diffOf("bun.lock", "@@ -1 +1 @@\n-a\n+b\n"))).toBe("nothing_to_review");
  });

  it("refuses paths that leave the repository", () => {
    expect(code(diffOf("../outside.ts", "@@ -1 +1 @@\n-a\n+b\n"))).toBe("invalid_path");
    for (const path of ["/etc/passwd", "C:/x", "a/../b", "a\\b", ".git/config", "a//b", ""]) expect(isSafeRepoPath(path), path).toBe(false);
    expect(isSafeRepoPath("a dir/.github/x.yml")).toBe(true);
  });

  it("finds credentials on added, removed and context lines, in hunk headers and in tests, without echoing them", () => {
    const line = `const t = "${TOKEN}";`;
    for (const diff of [
      diffOf("src/a.ts", `@@ -1 +1 @@\n-a\n+${line}\n`),
      diffOf("src/a.ts", `@@ -1 +1 @@\n-${line}\n+b\n`),
      diffOf("src/a.ts", `@@ -1,2 +1,2 @@\n ${line}\n-a\n+b\n`),
      diffOf("src/a.ts", `@@ -9 +9 @@ ${line}\n-a\n+b\n`),
      diffOf("test/a.test.ts", `@@ -1 +1 @@\n-a\n+${line}\n`),
      diffOf("src/min.ts", `@@ -1 +1 @@\n-a\n+${"y".repeat(5_000)} ${line}\n`),
    ]) {
      const result = checkLocalDiff(diff);
      expect(result).toMatchObject({ ok: false, code: "secrets_detected", secrets: [{ what: "GitHub token" }] });
      expect(JSON.stringify(result)).not.toContain(TOKEN.slice(4));
    }
  });

  it("refuses credential files by name, but not their templates", () => {
    expect(checkLocalDiff(diffOf(".env", "@@ -1 +1 @@\n-A=1\n+A=2\n"))).toMatchObject({ code: "secrets_detected", secrets: [{ path: ".env", what: "credential file" }] });
    const renamed = "diff --git a/.env b/notes.txt\nsimilarity index 50%\nrename from .env\nrename to notes.txt\n--- a/.env\n+++ b/notes.txt\n@@ -1 +1 @@\n-A=1\n+A=2\n";
    expect(checkLocalDiff(renamed)).toMatchObject({ code: "secrets_detected", secrets: [{ path: ".env", what: "credential file" }] });
    expect(code(diffOf(".env.example", "@@ -1 +1 @@\n-A=1\n+A=2\n"))).toBe("ok");
  });

  it("refuses a credential file in a test or example folder, but not source code or templates there", () => {
    for (const path of ["test/.env", "tests/fixtures/server.key", "examples/.env"]) expect(code(diffOf(path, "@@ -1 +1 @@\n-A=1\n+A=2\n")), path).toBe("secrets_detected");
    for (const path of ["test/credentials.ts", "test/.env.example", "test/credentials.sample.json"]) expect(code(diffOf(path, "@@ -1 +1 @@\n-A=1\n+A=2\n")), path).toBe("ok");
  });

  it("finds a real key on a line that mentions an example, and lets a made-up key through", () => {
    const add = (line: string) => diffOf("src/a.ts", `@@ -1 +1 @@\n-a\n+${line}\n`);
    for (const note of ["see example", "mock", "TEST_KEY", "placeholder"]) expect(code(add(`const t = "${TOKEN}"; // ${note}`)), note).toBe("secrets_detected");
    expect(code(add(`const t = "${["gh", "p_"].join("")}EXAMPLE8vKq2LmZ9xT4bWn7YcH3jDf6GpS1aEu5`))).toBe("ok");
    // Reviews of pull requests keep skipping such lines.
    expect(scanDiffForSecrets(parseUnifiedDiff(add(`const t = "${TOKEN}"; // see example`)))).toEqual([]);
  });

  it("refuses AWS secret keys, Prunae tokens and passwords, without echoing them", () => {
    // Put together here, so no literal credential is committed.
    const [aws, prl, pass] = ["wJq7rX9tnF2MIvK7+DbGzPx", "R8vKq2LmZ9xT4bWn7YcH3jDf6GpS", "Xk29!fjq"].map((s, i) => s + ["RfiC8Yq3LkEdTz4Mu", "1aEu5NkVq8Zt2Lw", "Lw83zP"][i]!) as [string, string, string];
    const add = (line: string, path = "src/a.ts") => diffOf(path, `@@ -1 +1 @@\n-a\n+${line}\n`);
    for (const [line, value, path] of [
      [`AWS_SECRET_ACCESS_KEY=${aws}`, aws, "deploy.sh"], [`secretAccessKey: "${aws}",`, aws], [`const t = "prl_${prl}";`, prl],
      [`password: '${pass}',`, pass], [`DB_PASSWORD=${pass}`, pass, "app.properties"], [`  password: ${pass} # prod`, pass, "config/app.yml"],
    ] as [string, string, string?][]) {
      const result = checkLocalDiff(add(line, path));
      expect(result, line).toMatchObject({ code: "secrets_detected" });
      expect(JSON.stringify(result)).not.toContain(value);
    }
  });

  it("does not take ordinary code for a password or a key", () => {
    const add = (line: string, path = "src/a.ts") => diffOf(path, `@@ -1 +1 @@\n-a\n+${line}\n`);
    for (const line of [
      "password = newPassword2", "password: hashPassword2(input),", 'type: "password"', 'password: "forgot-password-2"', 'password: "Enter your Password 1!"', 'password: "/Reset/v2/form"',
      "const password = process.env.DB_PASSWORD_2;", 'password: "${DB_Password1}"', 'secretAccessKey: env.AWS_SECRET_ACCESS_KEY,', "const prl_total = 1;",
    ]) expect(code(add(line)), line).toBe("ok");
    expect(code(add("password: ${DB_PASSWORD1}", "app.yml"))).toBe("ok");
    expect(code(add('password: "Xk29!fjqLw83zP"', "test/login.test.ts"))).toBe("ok");
    // A guess is reason enough not to send, not to accuse a pull request.
    expect(scanDiffForSecrets(parseUnifiedDiff(add('password: "Xk29!fjqLw83zP"')))).toEqual([]);
  });

  it("takes a file that became a symlink as one modified file", () => {
    const typechange = "diff --git a/l b/l\ndeleted file mode 100644\n--- a/l\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-x\n-y\n"
      + "diff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+k.ts\n\\ No newline at end of file\n";
    const result = checkLocalDiff(typechange + SMALL);
    expect(result.ok && result.files.map(f => [f.newPath, f.status, f.additions, f.deletions])).toEqual([["l", "modified", 1, 2], ["src/a.ts", "modified", 1, 1]]);
    expect(applyFileDiff("x\ny\n", parseLocalDiff(typechange)[0]!)).toBe("k.ts\n");
    // The other way around, and with an unchanged mode: the link's text is not what GitHub answers for its path.
    const back = parseLocalDiff("diff --git a/a.ts b/a.ts\ndeleted file mode 120000\n--- a/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-k.ts\ndiff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n");
    expect(back).toMatchObject([{ status: "modified", baseIsSymlink: true }]);
    const mode = (value: string) => parseUnifiedDiff(`diff --git a/a.ts b/a.ts\nindex 1111111..2222222 ${value}\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-k.ts\n+l.ts\n`)[0]!.baseIsSymlink;
    expect([mode("120000"), mode("100644"), parseLocalDiff(typechange)[0]!.baseIsSymlink]).toEqual([true, undefined, undefined]);
    // Any other repetition is still refused, and so is a secret in either half.
    expect(code(typechange + typechange)).toBe("invalid_diff");
    expect(code(typechange.replace("-x", `-${TOKEN}`))).toBe("secrets_detected");
  });
});

describe("applyFileDiff", () => {
  const apply = (base: string | null, diff: string) => applyFileDiff(base, parseUnifiedDiff(diff)[0]!);

  it("rebuilds the changed file across several hunks and CRLF", () => {
    const base = Array.from({ length: 12 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
    const diff = diffOf("a.ts", "@@ -1,2 +1,3 @@\n l1\n+new\n l2\n@@ -10,2 +11,1 @@\n l10\n-l11\n");
    const expected = base.replace("l1\n", "l1\nnew\n").replace("l11\n", "");
    expect(apply(base, diff)).toBe(expected);
    expect(apply(base.replace(/\n/g, "\r\n"), diff)).toBe(expected);
  });

  it("inserts with no context, adds and empties files", () => {
    expect(apply("a\nb\n", diffOf("a.ts", "@@ -1,0 +2 @@\n+x\n"))).toBe("a\nx\nb\n");
    expect(apply(null, "diff --git a/n.ts b/n.ts\nnew file mode 100644\n--- /dev/null\n+++ b/n.ts\n@@ -0,0 +1,2 @@\n+a\n+b\n")).toBe("a\nb\n");
    expect(apply("a\n", diffOf("a.ts", "@@ -1 +0,0 @@\n-a\n"))).toBe("");
    expect(apply("same\n", "diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\nrename to b.ts\n")).toBe("same\n");
  });

  it("ignores a byte order mark, which the base read from GitHub does not have", () => {
    const edit = diffOf("a.cs", "@@ -1,2 +1,2 @@\n \uFEFFusing A;\n-b\n+c\n");
    for (const base of ["using A;\nb\n", "\uFEFFusing A;\nb\n"]) expect(apply(base, edit)).toBe("using A;\nc\n");
    expect(apply("a\n", diffOf("a.cs", "@@ -1 +1 @@\n-\uFEFFa\n+a\n"))).toBe("a\n");
    expect(apply(null, "diff --git a/n.cs b/n.cs\nnew file mode 100644\n--- /dev/null\n+++ b/n.cs\n@@ -0,0 +1 @@\n+\uFEFFa\n")).toBe("a\n");
    // Anywhere else it is part of the code.
    expect(apply("a\nb\n", diffOf("a.cs", "@@ -1,2 +1,2 @@\n a\n-\uFEFFb\n+c\n"))).toBeNull();
  });

  it("gives nothing when the base is another revision", () => {
    expect(apply("one\nother\n", SMALL)).toBeNull();
    expect(apply("one\n", diffOf("a.ts", "@@ -40 +40 @@\n-a\n+b\n"))).toBeNull();
    expect(apply(null, SMALL)).toBeNull();
  });
});
