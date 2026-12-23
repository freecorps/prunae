import { expect, it } from "vitest";
import { intentDiff, verifyEvidence } from "../src/review/intent.ts";

const criteria = [{ id: "12:3", text: "Revoke sessions after a password change" }];
const diff = ["diff --git a/auth.ts b/auth.ts", "--- a/auth.ts", "+++ b/auth.ts",
  "@@ -1 +1,2 @@", " changePassword()", "+revokeSessions()"].join("\n");
const answer = { id: "12:3", verdict: "met", path: "auth.ts", line: 2, quote: "revokeSessions()", reason: "Direct call" };

it("requires a unique, exact added implementation line", () => {
  expect(verifyEvidence([answer], criteria, diff)).toEqual([{ id: "12:3", status: "met", path: "auth.ts", line: 2 }]);
  for (const patch of [{ quote: "login()" }, { line: 1 }, { path: "fake" }, { reason: "" }, { id: "fake" }]) {
    expect(verifyEvidence([{ ...answer, ...patch }], criteria, diff)).toEqual([]);
  }
  expect(verifyEvidence([answer, answer], criteria, diff)).toEqual([]);
  expect(verifyEvidence([{ ...answer, verdict: "contradicted", quote: "keepSessions()" }], criteria,
    diff.replace("revokeSessions()", "keepSessions()"))[0]?.status).toBe("contradicted");
});

it("a login test cannot establish session revocation even when the model claims it does", () => {
  const test = diff.replaceAll("auth.ts", "login.test.ts").replace("revokeSessions()", "login()");
  expect(verifyEvidence([{ ...answer, path: "login.test.ts", quote: "login()" }], criteria, test)).toEqual([]);
});

it("keeps documentation, fixtures and excluded files out of implementation evidence", () => {
  for (const path of ["README.md", "docs/example.ts", "fixtures/example.ts"]) {
    expect(verifyEvidence([{ ...answer, path }], criteria, diff.replaceAll("auth.ts", path))).toEqual([]);
  }
  expect(intentDiff(diff, ["auth.ts"])).toBe("");
  expect(intentDiff(diff.replaceAll("auth.ts", ".env.local"), [])).toBe("");
  expect(intentDiff(diff, [])).toBe(diff);
});

/** Submits the last of `lines`, all added to `path`, as evidence. */
function accepts(path: string, ...lines: string[]) {
  const added = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => `+${line}`)].join("\n");
  const row = { ...answer, path, line: lines.length, quote: lines.at(-1)!.trim() };
  return verifyEvidence([row], criteria, added).length === 1;
}

it.each([
  ["auth.ts", "  #revoke() {"], ["auth.js", "  *items() {"], ["auth.ts", "  *[Symbol.iterator]() {"],
  ["auth.c", "#include <session.h>"], ["auth.hpp", "#define REVOKE 1"], ["auth.c", "*session = NULL;"],
  ["Auth.cs", "#if REVOKE"], ["app.css", "#nav { color: red; }"], ["auth.rs", "#[derive(Debug)]"],
  ["auth.rs", "#![forbid(unsafe_code)]"], ["auth.ts", "--sessions;"], ["index.html", "<button>Revoke</button>"],
  ["auth.sql", "DELETE FROM sessions;"], ["auth.lua", "revoke()"], ["auth.py", "*sessions,"],
  ["deploy.sh", "--revoke \\"], ["Dockerfile", "RUN revoke"], ["auth.php", "'revoke' => true,"],
])("accepts code as evidence in %s: %s", (path, line) => {
  expect(accepts(path, line)).toBe(true);
});

it.each([
  ["auth.ts", "// revoke"], ["auth.ts", "/* revoke */"], ["auth.ts", " * revoke"], ["auth.ts", " *revoke sessions"],
  ["auth.ts", " */"], ["auth.ts", "/* x */ revoke()"], ["auth.tsx", "{/* revoke */}"], ["cli.js", "#!/usr/bin/env node"],
  ["Auth.cs", "#region Revoke sessions"], ["auth.go", "// revoke"], ["app.css", "/* revoke */"],
  ["index.html", "<!-- revoke -->"], ["App.vue", "<!-- revoke -->"], ["App.vue", "// revoke"], ["index.html", "-->"],
  ["auth.sql", "-- revoke"], ["auth.lua", "-- revoke"], ["Auth.hs", "-- revoke"], ["Auth.hs", "{- revoke -}"],
  ["Dockerfile", "# revoke"], ["build/Makefile", "# revoke"], ["ci.yaml", "# revoke"], ["ci.yml", "# revoke"],
  ["app.toml", "# revoke"], ["auth.py", "# revoke"], ["auth.rb", "# revoke"], ["deploy.sh", "#!/bin/sh"],
  ["auth.unknown", "# revoke"], ["auth.unknown", "-- revoke"], ["auth.unknown", "<!-- revoke -->"],
  ["auth.unknown", "// revoke"], ["auth.unknown", "* revoke"], ["auth.lisp", "; revoke"], ["auth.erl", "% revoke"],
  ["auth.ml", "(* revoke *)"], ["auth.vb", "' revoke"], ["auth.ts", "};"],
])("rejects comments as evidence in %s: %s", (path, line) => {
  expect(accepts(path, line)).toBe(false);
});

it("rejects prose inside a visibly open block comment, and accepts code after it closes", () => {
  expect(accepts("auth.ts", "/*", "revoke()")).toBe(false);
  expect(accepts("index.html", "<!--", "Revoke sessions")).toBe(false);
  expect(accepts("auth.ts", "/*", "note", "*/", "revoke()")).toBe(true);
  expect(accepts("auth.ts", "// matches src/*", "revoke()")).toBe(true);
});
