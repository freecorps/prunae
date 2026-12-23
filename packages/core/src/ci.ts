import { parseUnifiedDiff } from "./diff.ts";

export type CiEvidence = {
  kind: "infrastructure" | "compiler" | "test" | "job";
  testFile?: string;
  location?: { path: string; line: number };
};

// Only promote locations confirmed by the diff. No raw messages or environment values leave the parser.
export function diagnoseCi(log: string, diff: string): CiEvidence {
  const clean = log.replace(/\x1b\[[0-9;]*m/g, "").replaceAll("\\", "/");
  if (/runner (?:has )?lost communication|lost communication with the runner|no space left on device|failed to acquire (?:a )?runner|runner is offline|hosted runner:[^\n]{1,160} lost communication with the server/i.test(clean)) {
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
