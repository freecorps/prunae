import { parseUnifiedDiff, formatHunk } from "@freecorps/prunae-core";
import { expect, it } from "vitest";
import { inputDigest, focusQuestions, missingPaths } from "../src/review/focus.ts";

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
