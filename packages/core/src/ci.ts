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

// Only promote locations confirmed by the diff. No raw messages or environment values leave the parser.
export function diagnoseCi(log: string, diff: string): CiEvidence {
  const clean = log.replace(/\x1b\[[0-9;]*m/g, "").replaceAll("\\", "/");
  if (clean.split("\n").some(isRunnerFailure)) {
    return { kind: "infrastructure" };
  }
  const files = parseUnifiedDiff(diff);
  const test = /\bFAIL(?:ED)?\s+([^\s]+\.(?:test|spec)\.[\w]+)/.exec(clean)?.[1];
  const kind = test || /AssertionError/.test(clean) ? "test"
    : /error TS\d+|:\d+:\d+: error:/.test(clean) ? "compiler" : "job";
  const testFile = test && files.find(f => f.newPath === test)?.newPath;
  const result: CiEvidence = { kind, ...(testFile ? { testFile } : {}) };
  const changed = new Map(files.map(file => [file.newPath, file]));
  for (const row of clean.split("\n")) {
    if (row.length > 4096) continue;
    const params = /::error ([^\r\n]*?)::/.exec(row)?.[1] ?? "";
    const fileParam = /(?:^|,)file=([^,]+)/.exec(params)?.[1];
    const lineParam = /(?:^|,)line=(\d+)(?:,|$)/.exec(params)?.[1];
    const diagnostic = /(?:^|\s)([^\s():]+)(?:\((\d+),\d+\): error TS\d+|:(\d+):\d+:? (?:error|Error)\b)/.exec(row.replace("##[error]", " "));
    const rawPath = params ? fileParam : diagnostic?.[1];
    const line = Number(params ? lineParam : diagnostic?.[2] ?? diagnostic?.[3]);
    if (!rawPath || !Number.isSafeInteger(line) || line < 1) continue;
    const path = rawPath.replace(/^(?:\/home\/runner\/work\/[^/]+\/[^/]+\/|\.\/)/, "");
    const file = changed.get(path);
    if (file?.hunks.some(h => h.lines.some(l => l.kind === "add" && l.newLine === line))) {
      return { ...result, location: { path, line } };
    }
  }
  return result;
}
