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

  it.each([
    "✓ retries when runner is offline",
    "   ✓ test/disk.test.ts > handles 'no space left on device' 3ms",
    "prunae-core test: ✓ disk > reports ENOSPC: no space left on device",
    "(pass) disk > write /x: no space left on device [0.10ms]",
    "ok 12 - maps error: no space left on device",
    "  - explains failure: no space left on device",
    "PASS test/runner.test.ts > runner has lost communication",
    "    handles ENOSPC: no space left on device",
    "AssertionError: expected 'ENOSPC: no space left on device, write' to be undefined",
    "##[error]Error: expected \"The runner has lost communication\" to equal \"\"",
    "const message = `failed to acquire runner`;",
  ])("does not mistake a quoted runner failure for a real one: %s", (line) => {
    const log = [line, "##[error]src/app.ts(2,1): error TS2304: Cannot find name 'broken'."]
      .map(row => `2026-12-23T18:00:00.0000000Z ${row}`).join("\r\n");
    const { kind, location } = diagnoseCi(log, diff);
    expect(kind).not.toBe("infrastructure");
    expect(location).toEqual({ path: "src/app.ts", line: 2 });
  });

  it.each([
    "##[error]The self-hosted runner: build-01 lost communication with the server. Verify the machine is running.",
    "::error title=Runner::The hosted runner: GitHub Actions 1 lost communication with the server.",
    "Lost communication with the runner",
    "The runner is offline.",
    "##[error]Failed to acquire a runner for this job",
    "##[error]No space left on device : '/home/runner/runners/2.330.0/_diag/Worker.log'",
    "Unhandled exception. System.IO.IOException: No space left on device : '/home/runner/x.log'",
    "npm error nospc ENOSPC: no space left on device, write",
    "Error: ENOSPC: no space left on device, write",
    "ERROR: failed to solve: write /var/lib/docker/x: no space left on device",
    "fatal: cannot create directory at 'src/app': No space left on device",
    "OSError: [Errno 28] No space left on device: '/tmp/x'",
    "error: could not write output: No space left on device (os error 28)",
  ])("recognises an emitted runner failure: %s", (line) => {
    const log = `src/app.ts(2,1): error TS2304\n2026-12-23T18:00:00.0000000Z ${line}\r\n`;
    expect(diagnoseCi(log, diff)).toEqual({ kind: "infrastructure" });
  });

  it("scans hostile log lines in linear time", () => {
    const started = performance.now();
    for (const part of ["'", " '\"`", "runner: ", "::error ", ": ", "no space left on device", "0"]) {
      expect(diagnoseCi(part.repeat(200_000), diff).kind).toBe("job");
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("locates errors in TypeScript pretty output", () => {
    const log = "\x1b[96msrc/app.ts\x1b[0m:\x1b[93m2\x1b[0m:\x1b[93m1\x1b[0m - \x1b[91merror\x1b[0m TS2304: secret";
    expect(diagnoseCi(log, diff)).toEqual({ kind: "compiler", location: { path: "src/app.ts", line: 2 } });
    expect(diagnoseCi("src/app.ts:1:1 - error TS2304: unrelated", diff)).toEqual({ kind: "compiler" });
  });

  it("resolves package-relative paths to the only changed file that has them", () => {
    const api = diff.replaceAll("src/app.ts", "apps/api/src/app.ts");
    const web = diff.replaceAll("src/app.ts", "apps/web/src/app.ts");
    const location = { path: "apps/api/src/app.ts", line: 2 };
    for (const path of ["src/app.ts", "./src/app.ts", "api/src/app.ts"]) {
      expect(diagnoseCi(`${path}(2,1): error TS2304`, api)).toEqual({ kind: "compiler", location });
    }
    expect(diagnoseCi("src/app.ts:2:1 - error TS2304", api).location).toEqual(location);
    expect(diagnoseCi("::error file=src/app.ts,line=2::failed", api)).toEqual({ kind: "job", location });
    // Unchanged line, ambiguous suffix, and an exact path that wins over a suffix.
    expect(diagnoseCi("src/app.ts(1,1): error TS2304", api)).toEqual({ kind: "compiler" });
    expect(diagnoseCi("src/app.ts(2,1): error TS2304", `${api}\n${web}`)).toEqual({ kind: "compiler" });
    expect(diagnoseCi("src/app.ts(2,1): error TS2304", `${api}\n${diff}`).location?.path).toBe("src/app.ts");
  });

  it("does not guess from weak, partial, absolute or parent paths", () => {
    const api = diff.replaceAll("src/app.ts", "apps/api/src/app.ts");
    const root = "/home/runner/work/project/project/";
    for (const path of ["app.ts", "./app.ts", "rc/app.ts", "/src/app.ts", `${root}src/app.ts`, "../src/app.ts", "x/../src/app.ts"]) {
      expect(diagnoseCi(`${path}(2,1): error TS2304`, api)).toEqual({ kind: "compiler" });
      expect(diagnoseCi(`::error file=${path},line=2::failed`, api)).toEqual({ kind: "job" });
    }
    expect(diagnoseCi("::error file=D:/src/app.ts,line=2::failed", api)).toEqual({ kind: "job" });
  });

  it("resolves failing test files in packages and Vitest projects", () => {
    const api = diff.replaceAll("src/app.ts", "apps/api/src/app.test.ts");
    const web = diff.replaceAll("src/app.ts", "apps/web/src/app.test.ts");
    const found = { kind: "test", testFile: "apps/api/src/app.test.ts" };
    expect(diagnoseCi("FAIL src/app.test.ts > secret", api)).toEqual(found);
    expect(diagnoseCi(" FAIL  |api| src/app.test.ts > secret", api)).toEqual(found);
    // Coloured logs print the project as a badge: only its padding is left once the colours are stripped.
    expect(diagnoseCi("\x1b[41m FAIL \x1b[49m \x1b[43m api \x1b[49m src/app.test.ts\x1b[2m > \x1b[22msecret", api)).toEqual(found);
    expect(diagnoseCi(" FAIL   api (chromium)  src/app.test.ts > secret", api)).toEqual(found);
    expect(diagnoseCi(" FAIL  src/app.test.ts > reads  src/other.test.ts", api)).toEqual(found);
    expect(diagnoseCi("FAIL src/app.test.ts > secret", `${api}\n${web}`)).toEqual({ kind: "test" });
    expect(diagnoseCi("FAIL app.test.ts > secret", api)).toEqual({ kind: "test" });
  });
});
