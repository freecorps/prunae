import { describe, expect, it } from "vitest";
import { BULK_DATA_MAX_CHANGED_LINES, classifyDiffFile, compileGlob, diffFilePath, filterDiffFiles, matchGlob, parseUnifiedDiff } from "../src/index.ts";
import type { DiffFile } from "../src/index.ts";
import { addedLinesFile } from "./helpers.ts";

function textFile(path: string, status: DiffFile["status"] = "modified"): DiffFile {
  const file = addedLinesFile(path, 5, 1);
  return status === "deleted" ? { ...file, status, newPath: "/dev/null" } : { ...file, status };
}

function reasonFor(path: string, options = {}): string | null {
  return classifyDiffFile(textFile(path), options)?.reason ?? null;
}

describe("matchGlob", () => {
  it("matches * within a single segment only", () => {
    expect(matchGlob("src/*.ts", "src/a.ts")).toBe(true);
    expect(matchGlob("src/*.ts", "src/deep/a.ts")).toBe(false);
  });

  it("matches ** across any number of segments, including none", () => {
    expect(matchGlob("src/**/*.ts", "src/a.ts")).toBe(true);
    expect(matchGlob("src/**/*.ts", "src/x/y/z/a.ts")).toBe(true);
    expect(matchGlob("**/fixtures/**", "fixtures/a.json")).toBe(true);
    expect(matchGlob("**/fixtures/**", "test/fixtures/deep/a.json")).toBe(true);
    expect(matchGlob("docs/**", "docs/a/b.md")).toBe(true);
    expect(matchGlob("docs/**", "src/docs/b.md")).toBe(false);
  });

  it("matches ? as exactly one non-slash character", () => {
    expect(matchGlob("file?.txt", "file1.txt")).toBe(true);
    expect(matchGlob("file?.txt", "file12.txt")).toBe(false);
    expect(matchGlob("a?b", "a/b")).toBe(false);
  });

  it("matches slash-free patterns at any depth and directory names as prefixes", () => {
    expect(matchGlob("*.snap", "a/b/__snapshots__/x.test.ts.snap")).toBe(true);
    expect(matchGlob("vendor", "lib/vendor/x.js")).toBe(true);
    expect(matchGlob("vendor/", "vendor/x.js")).toBe(true);
    expect(matchGlob("vendor", "lib/vendored.js")).toBe(false);
  });

  it("anchors patterns that contain a slash, or start with one, at the root", () => {
    expect(matchGlob("/build", "build/out.js")).toBe(true);
    expect(matchGlob("/build", "pkg/build/out.js")).toBe(false);
    expect(matchGlob("apps/web/public", "apps/web/public/logo.svg")).toBe(true);
    expect(matchGlob("web/public", "apps/web/public/logo.svg")).toBe(false);
    expect(matchGlob("./scripts/*.sh", "scripts/release.sh")).toBe(true);
  });

  it("treats regex metacharacters literally and is case-sensitive", () => {
    expect(matchGlob("a+b(1).ts", "a+b(1).ts")).toBe(true);
    expect(matchGlob("a+b(1).ts", "aab1.ts")).toBe(false);
    expect(matchGlob("*.[jt]s", "x.js")).toBe(false);
    expect(matchGlob("*.[jt]s", "x.[jt]s")).toBe(true);
    expect(matchGlob("README.md", "readme.md")).toBe(false);
    expect(matchGlob("$x^", "$x^")).toBe(true);
  });

  it("caches compiled patterns", () => {
    expect(compileGlob("**/*.ts")).toBe(compileGlob("**/*.ts"));
  });
});

describe("filterDiffFiles", () => {
  it("skips every built-in lockfile at any depth", () => {
    for (const name of [
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "uv.lock",
      "Cargo.lock",
      "go.sum",
      "poetry.lock",
      "composer.lock",
      "Gemfile.lock",
    ]) {
      expect(reasonFor(name), name).toBe("lockfile");
      expect(reasonFor(`apps/api/${name}`), name).toBe("lockfile");
    }
    expect(reasonFor("src/lockfile.ts")).toBeNull();
    expect(reasonFor("go.mod")).toBeNull();
  });

  it("skips minified, source-map, snapshot, generated and vendored files", () => {
    expect(reasonFor("public/app.min.js")).toBe("minified");
    expect(reasonFor("public/app.min.css")).toBe("minified");
    expect(reasonFor("public/app.js.map")).toBe("sourcemap");
    expect(reasonFor("test/__snapshots__/a.test.ts.snap")).toBe("snapshot");
    expect(reasonFor("dist/index.js")).toBe("generated");
    expect(reasonFor("packages/core/dist/index.d.ts")).toBe("generated");
    expect(reasonFor("apps/api/ember/_generated/server.ts")).toBe("generated");
    expect(reasonFor("proto/user.pb.go")).toBe("generated");
    expect(reasonFor("vendor/github.com/x/y.go")).toBe("vendored");
    expect(reasonFor("node_modules/react/index.js")).toBe("vendored");
    expect(reasonFor("src/distance.ts")).toBeNull();
    expect(reasonFor("src/minify.js")).toBeNull();
  });

  it("skips data files only when the change is bulk", () => {
    const bulk = (path: string, extra = 1) => addedLinesFile(path, 1, BULK_DATA_MAX_CHANGED_LINES + extra);
    expect(classifyDiffFile(bulk("packages/fiscal/src/schemas.json"))).toMatchObject({ reason: "bulk_data" });
    expect(classifyDiffFile(bulk("tests/fixtures/oracle/expectations.json"))?.detail).toContain("changed lines");
    expect(classifyDiffFile(bulk("data/export.csv"))?.reason).toBe("bulk_data");
    expect(classifyDiffFile(bulk("schemas/nfe.xsd"))?.reason).toBe("bulk_data");
    expect(classifyDiffFile(bulk("exports/Report.CSV"))?.reason).toBe("bulk_data");
    expect(classifyDiffFile(bulk("packages/fiscal/src/schemas.json", 0))).toBeNull();
    expect(classifyDiffFile(bulk("src/big-module.ts"))).toBeNull();
    expect(reasonFor("package.json")).toBeNull();
    expect(classifyDiffFile(bulk("packages/fiscal/src/schemas.json"), { include: ["**/schemas.json"] })).toBeNull();
    expect(classifyDiffFile(bulk("packages/fiscal/src/schemas.json"), { useDefaultRules: false })).toBeNull();
  });

  it("skips binary files flagged by the parser or recognised by extension", () => {
    const parsed = parseUnifiedDiff(
      ["diff --git a/logo.svg.bak b/logo.svg.bak", "Binary files a/logo.svg.bak and b/logo.svg.bak differ"].join("\n"),
    );
    expect(classifyDiffFile(parsed[0]!)?.reason).toBe("binary");
    expect(reasonFor("assets/photo.PNG")).toBe("binary");
    expect(reasonFor("fonts/Inter.woff2")).toBe("binary");
    expect(reasonFor("assets/logo.svg")).toBeNull();
    expect(reasonFor(".env")).toBeNull();
  });

  it("skips files with no reviewable lines, such as pure renames", () => {
    const [rename] = parseUnifiedDiff(
      ["diff --git a/src/old.ts b/src/new.ts", "similarity index 100%", "rename from src/old.ts", "rename to src/new.ts"].join("\n"),
    );
    expect(rename!.status).toBe("renamed");
    expect(classifyDiffFile(rename!)?.reason).toBe("empty");
  });

  it("keeps renamed files with edits and matches them by their new path", () => {
    const [renamed] = parseUnifiedDiff(
      [
        "diff --git a/vendor/lib.ts b/src/lib.ts",
        "similarity index 90%",
        "rename from vendor/lib.ts",
        "rename to src/lib.ts",
        "--- a/vendor/lib.ts",
        "+++ b/src/lib.ts",
        "@@ -1,2 +1,2 @@",
        " export const a = 1;",
        "-export const b = 2;",
        "+export const b = 3;",
      ].join("\n"),
    );
    expect(diffFilePath(renamed!)).toBe("src/lib.ts");
    expect(classifyDiffFile(renamed!)).toBeNull();
  });

  it("keeps deleted files by default, matches them by their old path, and can skip them", () => {
    const [deleted] = parseUnifiedDiff(
      [
        "diff --git a/src/gone.ts b/src/gone.ts",
        "deleted file mode 100644",
        "--- a/src/gone.ts",
        "+++ /dev/null",
        "@@ -1,2 +0,0 @@",
        "-export const a = 1;",
        "-export const b = 2;",
      ].join("\n"),
    );
    expect(deleted!.status).toBe("deleted");
    expect(diffFilePath(deleted!)).toBe("src/gone.ts");
    expect(classifyDiffFile(deleted!)).toBeNull();
    expect(classifyDiffFile(deleted!, { skipDeleted: true })?.reason).toBe("deleted");
    expect(classifyDiffFile(deleted!, { exclude: ["src/gone.ts"] })?.reason).toBe("excluded");
    expect(classifyDiffFile(textFile("dist/old.js", "deleted"))?.reason).toBe("generated");
  });

  it("applies custom exclusions with the matching pattern as detail", () => {
    const skipped = classifyDiffFile(textFile("docs/guide/intro.md"), { exclude: ["*.png", "docs/**"] });
    expect(skipped).toMatchObject({ reason: "excluded", detail: "docs/**" });
    expect(reasonFor("src/docs.ts", { exclude: ["docs/**"] })).toBeNull();
  });

  it("lets include override built-in rules but never exclude or binary", () => {
    expect(reasonFor("vendor/patched/lib.go", { include: ["vendor/patched/**"] })).toBeNull();
    expect(reasonFor("vendor/other/lib.go", { include: ["vendor/patched/**"] })).toBe("vendored");
    expect(reasonFor("vendor/patched/lib.go", { include: ["vendor/**"], exclude: ["vendor/patched/**"] })).toBe("excluded");
    expect(reasonFor("vendor/logo.png", { include: ["vendor/**"] })).toBe("binary");
  });

  it("can turn the built-in rules off", () => {
    expect(reasonFor("yarn.lock", { useDefaultRules: false })).toBeNull();
    expect(reasonFor("a.png", { useDefaultRules: false })).toBe("binary");
  });

  it("returns kept and skipped lists in input order", () => {
    const files = [textFile("src/a.ts"), textFile("bun.lock"), textFile("src/b.ts"), textFile("dist/x.js")];
    const { kept, skipped } = filterDiffFiles(files);
    expect(kept.map(diffFilePath)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(skipped.map((s) => [diffFilePath(s.file), s.reason, s.detail])).toEqual([
      ["bun.lock", "lockfile", "bun.lock"],
      ["dist/x.js", "generated", "dist"],
    ]);
    expect(skipped[0]!.file).toBe(files[1]);
  });

  it("omits detail when no pattern was involved", () => {
    const skipped = classifyDiffFile(textFile("a.png"));
    expect(skipped).not.toHaveProperty("detail");
  });
});
