import type { DiffFile, DiffHunk, DiffLine } from "../src/index.ts";

/** A modified file with one hunk: a context line at `start`, `count` added lines, then a closing context line. */
export function addedLinesFile(path: string, start: number, count: number, content = (i: number) => `const v${i} = ${i};`): DiffFile {
  const lines: DiffLine[] = [{ kind: "context", content: "// before", oldLine: start, newLine: start }];
  for (let i = 0; i < count; i += 1) lines.push({ kind: "add", content: content(i), oldLine: null, newLine: start + 1 + i });
  lines.push({ kind: "context", content: "// after", oldLine: start + 1, newLine: start + 1 + count });
  const hunk: DiffHunk = {
    header: `@@ -${start},2 +${start},${count + 2} @@`,
    oldStart: start,
    oldCount: 2,
    newStart: start,
    newCount: count + 2,
    lines,
  };
  return { oldPath: path, newPath: path, status: "modified", isBinary: false, additions: count, deletions: 0, hunks: [hunk] };
}

/** A brand-new file: a single hunk of `count` added lines. */
export function newFile(path: string, count: number, content = (i: number) => `export const value${i} = compute(${i}, "${path}");`): DiffFile {
  const lines: DiffLine[] = [];
  for (let i = 0; i < count; i += 1) lines.push({ kind: "add", content: content(i), oldLine: null, newLine: i + 1 });
  return {
    oldPath: "/dev/null",
    newPath: path,
    status: "added",
    isBinary: false,
    additions: count,
    deletions: 0,
    hunks: [{ header: `@@ -0,0 +1,${count} @@`, oldStart: 0, oldCount: 0, newStart: 1, newCount: count, lines }],
  };
}

/** A file with several separate hunks, each `linesPerHunk` added lines, spaced 100 lines apart. */
export function multiHunkFile(path: string, hunks: number, linesPerHunk: number): DiffFile {
  const file: DiffFile = { oldPath: path, newPath: path, status: "modified", isBinary: false, additions: 0, deletions: 0, hunks: [] };
  for (let h = 0; h < hunks; h += 1) {
    const one = addedLinesFile(path, 10 + h * 100 + h * linesPerHunk, linesPerHunk, (i) => `hunk${h}.line${i} = doSomething(${i});`);
    file.hunks.push(one.hunks[0] as DiffHunk);
    file.additions += linesPerHunk;
  }
  // Keep base line numbers consistent across hunks: shift old lines by the lines added before each hunk.
  let added = 0;
  for (const hunk of file.hunks) {
    hunk.oldStart -= added;
    hunk.header = `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
    for (const line of hunk.lines) if (line.oldLine !== null) line.oldLine -= added;
    added += linesPerHunk;
  }
  return file;
}
