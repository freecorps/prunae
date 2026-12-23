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
