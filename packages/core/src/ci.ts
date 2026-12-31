import { parseUnifiedDiff } from "./diff.ts";

export type CiEvidence = {
  kind: "infrastructure" | "compiler" | "test" | "job";
  testFile?: string;
  location?: { path: string; line: number };
};

const RUNNER_FAILURE = /^(?:error: )?(?:(?:the )?(?:(?:self-)?hosted )?runner(?:: .{1,160}?)? (?:(?:has )?lost communication|is offline)|(?:(?:the server|github) )?(?:has )?lost communication with the runner|failed to acquire (?:a )?runner)\b/i;
// The phrase opens the message or closes an error chain ("write /x: no space left on device").
const DISK_FULL = /(?:^|(?<!ENOSPC)[:\]] )(?:(?:npm (?:err!|error) )?(?:nospc |error )?ENOSPC[:,] )?no space left on device(?=$|[.,:;]| [:(@[])/i;
// Test reporters, optionally behind a workspace prefix ("core test: ✓ title").
const TEST_REPORT = /[✓✔√×✗✘❯●○↓]|(?:^|: )\s*(?:(?:PASS|FAIL|(?:not )?ok)\b|\((?:pass|fail|skip|todo)\)|-{1,3} |=== |# Subtest|\d+\) )/;

// Logs also carry test titles and assertions that quote these phrases; only the message itself counts.
function isRunnerFailure(row: string): boolean {
  const message = row.trim()
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, "")
    .replace(/^(?:##\[error\]|::error(?: .*?)?::)\s*/, "")
    .replace(/(?<!\w)(?:'[^']*(?:'|$)|"[^"]*(?:"|$)|`[^`]*(?:`|$))/g, '""');
  return RUNNER_FAILURE.test(message) || (DISK_FULL.test(message) && !TEST_REPORT.test(message));
}

// Tools run inside a monorepo package print package-relative paths. Accept one only when a single changed
// file ends with it; bare names, absolute paths and parent segments are too weak to guess from.
function resolveChangedPath(rawPath: string, changed: ReadonlySet<string>): string | undefined {
  const path = rawPath.replace(/^(?:\/home\/runner\/work\/[^/]+\/[^/]+\/|\.\/)/, "");
  if (changed.has(path)) return path;
  if (!path.includes("/") || /^(?:\/|[A-Za-z]:)|(?:^|\/)\.\.(?:\/|$)/.test(rawPath)) return undefined;
  const matches = [...changed].filter(file => file.endsWith(`/${path}`));
  return matches.length === 1 ? matches[0] : undefined;
}

// Only promote locations confirmed by the diff. No raw messages or environment values leave the parser.
export function diagnoseCi(log: string, diff: string): CiEvidence {
  const clean = log.replace(/\x1b\[[0-9;]*m/g, "").replaceAll("\\", "/");
  if (clean.split("\n").some(isRunnerFailure)) {
    return { kind: "infrastructure" };
  }
  const files = parseUnifiedDiff(diff);
  // Vitest names the project before the file: "|cli|" in plain logs, a padded " cli " badge once colours are stripped.
  const test = /\bFAIL(?:ED)?\s+(?:\|[^|\r\n]{1,100}\|\s+|[^\s|][^|\r\n]{0,99}?[ \t]{2,})??([^\s]+\.(?:test|spec)\.[\w]+)/.exec(clean)?.[1];
  const kind = test || /AssertionError/.test(clean) ? "test"
    : /error TS\d+|:\d+:\d+: error:/.test(clean) ? "compiler" : "job";
  const changed = new Map(files.map(file => [file.newPath, file]));
  const paths = new Set(changed.keys());
  const testFile = test && resolveChangedPath(test, paths);
  const result: CiEvidence = { kind, ...(testFile ? { testFile } : {}) };
  for (const row of clean.split("\n")) {
    if (row.length > 4096) continue;
    const params = /::error ([^\r\n]*?)::/.exec(row)?.[1] ?? "";
    const fileParam = /(?:^|,)file=([^,]+)/.exec(params)?.[1];
    const lineParam = /(?:^|,)line=(\d+)(?:,|$)/.exec(params)?.[1];
    const diagnostic = /(?:^|\s)([^\s():]+)(?:\((\d+),\d+\): error TS\d+|:(\d+):\d+(?::| -)? (?:error|Error)\b)/.exec(row.replace("##[error]", " "));
    const rawPath = params ? fileParam : diagnostic?.[1];
    const line = Number(params ? lineParam : diagnostic?.[2] ?? diagnostic?.[3]);
    if (!rawPath || !Number.isSafeInteger(line) || line < 1) continue;
    const path = resolveChangedPath(rawPath, paths);
    if (path && changed.get(path)?.hunks.some(h => h.lines.some(l => l.kind === "add" && l.newLine === line))) {
      return { ...result, location: { path, line } };
    }
  }
  return result;
}
