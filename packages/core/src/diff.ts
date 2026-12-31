import type { DiffFile, DiffHunk, DiffLine } from "./types.ts";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const GIT_ESCAPES: Record<string, string> = {
  a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", '"': '"', "\\": "\\",
};

function gitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  // Git quotes non-ASCII bytes in octal. Decode each run together as UTF-8.
  return raw.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\[abtnvfr"\\]/g, escape => {
    if (escape.length === 2) return GIT_ESCAPES[escape[1]!]!;
    const bytes = escape.replace(/\\([0-3][0-7]{2})/g, (_, octal: string) =>
      "%" + parseInt(octal, 8).toString(16).padStart(2, "0"));
    try {
      return decodeURIComponent(bytes);
    } catch {
      return escape; // Preserve non-UTF-8 filenames without aborting the review.
    }
  });
}

function stripPrefix(raw: string): string {
  return gitPath(raw).replace(/^[ab]\//, "");
}

/**
 * Parses a Git unified diff string into structured files, hunks, and line coordinates.
 * Pure TypeScript with zero Node/fs dependencies so it runs identically in workerd and tests.
 */
export function parseUnifiedDiff(diffText: string): DiffFile[] {
  const files: DiffFile[] = [];
  const rawLines = diffText.replace(/\r\n/g, "\n").split("\n");

  let currentFile: DiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawLines) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git ("a\/(?:[^"\\]|\\.)*"|a\/.+) ("b\/(?:[^"\\]|\\.)*"|b\/.+)$/.exec(line);
      const oldPath = stripPrefix(match?.[1] ?? "");
      const newPath = stripPrefix(match?.[2] ?? "");
      currentFile = {
        oldPath,
        newPath,
        status: "modified",
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      currentHunk = null;
      files.push(currentFile);
      continue;
    }

    if (!currentFile) continue;

    // The `index` line has the mode when it did not change.
    if (!currentHunk && /^(?:deleted file mode|index \S+) 120000$/.test(line)) currentFile.baseIsSymlink = true;
    if (line.startsWith("new file mode ")) {
      currentFile.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      currentFile.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      currentFile.status = "renamed";
      currentFile.oldPath = gitPath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      currentFile.status = "renamed";
      currentFile.newPath = gitPath(line.slice("rename to ".length));
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      currentFile.isBinary = true;
      continue;
    }
    // Git appends a tab to space-containing paths. Inside a hunk these markers are edits.
    if (!currentHunk && line.startsWith("--- ")) {
      const p = stripPrefix(line.slice(4).replace(/\t$/, ""));
      if (p === "/dev/null") currentFile.status = "added";
      else currentFile.oldPath = p;
      continue;
    }
    if (!currentHunk && line.startsWith("+++ ")) {
      const p = stripPrefix(line.slice(4).replace(/\t$/, ""));
      if (p === "/dev/null") currentFile.status = "deleted";
      else currentFile.newPath = p;
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[3]);
      currentHunk = {
        header: line,
        oldStart: oldLine,
        oldCount: hunkMatch[2] === undefined ? 1 : Number(hunkMatch[2]),
        newStart: newLine,
        newCount: hunkMatch[4] === undefined ? 1 : Number(hunkMatch[4]),
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;
    if (line === "\\ No newline at end of file") continue;

    let diffLine: DiffLine | null = null;
    if (line.startsWith("+")) {
      diffLine = { kind: "add", content: line.slice(1), oldLine: null, newLine };
      newLine += 1;
      currentFile.additions += 1;
    } else if (line.startsWith("-")) {
      diffLine = { kind: "del", content: line.slice(1), oldLine, newLine: null };
      oldLine += 1;
      currentFile.deletions += 1;
    } else if (line.startsWith(" ")) {
      diffLine = { kind: "context", content: line.slice(1), oldLine, newLine };
      oldLine += 1;
      newLine += 1;
    }

    if (diffLine) currentHunk.lines.push(diffLine);
  }

  return files;
}
