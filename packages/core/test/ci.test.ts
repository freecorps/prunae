import { describe, expect, it } from "vitest";
import { diagnoseCi } from "../src/ci.ts";

const diff = [
  "diff --git a/src/app.ts b/src/app.ts", "--- a/src/app.ts", "+++ b/src/app.ts",
  "@@ -1 +1,2 @@", " unchanged", "+broken()",
].join("\n");

describe("CI evidence", () => {
  it("requires an exact added line and never returns the log message", () => {
    expect(diagnoseCi("src/app.ts(2,1): error TS2304: TOKEN=do-not-store", diff))
      .toEqual({ kind: "compiler", location: { path: "src/app.ts", line: 2 } });
    expect(diagnoseCi("src/app.ts(1,1): error TS2304: unrelated", diff)).toEqual({ kind: "compiler" });
    expect(diagnoseCi("other/src/app.ts(2,1): error TS2304: unrelated", diff)).toEqual({ kind: "compiler" });
  });

  it("never reads annotation coordinates from the error message", () => {
    expect(diagnoseCi("::error file=src/app.ts,col=3::Failure, line=2", diff)).toEqual({ kind: "job" });
    expect(diagnoseCi("::error endline=2,file=src/app.ts::error", diff)).toEqual({ kind: "job" });
    expect(diagnoseCi("##[error]src/app.ts(2,1): error TS2304", diff).location?.line).toBe(2);
    expect(diagnoseCi("The hosted runner: GitHub Actions 1 lost communication with the server.", diff).kind)
      .toBe("infrastructure");
  });

  it("identifies a failing test file without retaining arbitrary test titles", () => {
    expect(diagnoseCi("FAIL src/app.test.ts > secret", diff.replaceAll("app.ts", "app.test.ts")))
      .toEqual({ kind: "test", testFile: "src/app.test.ts" });
  });

  it("keeps runner failures separate even when a diagnostic appears", () => {
    expect(diagnoseCi("src/app.ts(2,1): error TS2304\nThe runner has lost communication", diff))
      .toEqual({ kind: "infrastructure" });
  });

  it("reads Actions annotations and degrades to job evidence when the diff is absent", () => {
    const log = "AssertionError\n::error file=/home/runner/work/project/project/src/app.ts,line=2,col=3::failed";
    expect(diagnoseCi(log, diff)).toEqual({ kind: "test", location: { path: "src/app.ts", line: 2 } });
    expect(diagnoseCi(log, "")).toEqual({ kind: "test" });
  });

  it("does not infer a changed line from historical Prunae failures without coordinates", () => {
    // Sanitized job shapes from runs 50669020650 and 51233148540.
    expect(diagnoseCi("prunae-web test: FAIL test/costs-rules-settings.test.tsx > endpoint dialog", diff))
      .toEqual({ kind: "test" });
    expect(diagnoseCi("prunae-web build: error: Failed to resolve vite command", diff)).toEqual({ kind: "job" });
  });
});
