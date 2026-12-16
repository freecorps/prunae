import type { DiffFile, DiffHunk, DiffLine } from "./types.ts";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

function stripPrefix(raw: string): string {
  if (raw === "/dev/null") return raw;
  return raw.replace(/^[ab]\//, "");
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
      const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      const oldPath = match?.[1] ?? "";
      const newPath = match?.[2] ?? "";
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
      currentFile.oldPath = line.slice("rename from ".length);
      continue;
    }
    if (line.startsWith("rename to ")) {
      currentFile.status = "renamed";
      currentFile.newPath = line.slice("rename to ".length);
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      currentFile.isBinary = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      const p = stripPrefix(line.slice(4));
      if (p === "/dev/null") currentFile.status = "added";
      else currentFile.oldPath = p;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const p = stripPrefix(line.slice(4));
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
