/**
 * Tool schemas offered to review calls, and the strict-but-forgiving parser for `submit_review`.
 *
 * Lookup tools (`read_file`, `search_files`, `find_usages`) are only ever offered on a part's first turn; their calls
 * are executed deterministically by `lookups.ts`, never by the model. `submit_review` is the only way a stage reports
 * findings.
 */
import { SEVERITIES, type Severity } from "@freecorps/prunae-core";
import { repairJson } from "../llm/jsonRepair.ts";
import { jsonObjectsIn, toolPayloads, type ParseResult, type ToolPayload } from "../llm/structured.ts";
import type { LlmToolCall, LlmToolDefinition } from "../llm/types.ts";
import type { DraftFinding, FindingSource } from "./types.ts";

export const SUBMIT_REVIEW = "submit_review";
export const LOOKUP_TOOL_NAMES = ["read_file", "search_files", "find_usages"] as const;
export type LookupToolName = (typeof LOOKUP_TOOL_NAMES)[number];

export function isLookupTool(name: string): name is LookupToolName {
  return (LOOKUP_TOOL_NAMES as readonly string[]).includes(name);
}

const FINDING_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", description: "Repository-relative path of a file changed by this PR." },
    line: { type: "integer", minimum: 1, description: "Head-side line number (the right-hand number in the diff)." },
    endLine: { type: "integer", minimum: 1, description: "Last line of a multi-line range (optional)." },
    severity: { type: "string", enum: [...SEVERITIES] },
    category: {
      type: "string",
      description: "One of: correctness, security, concurrency, performance, reliability, api-contract, data-loss, maintainability.",
    },
    confidence: { type: "number", minimum: 0, maximum: 1, description: "How sure you are that this is a real defect." },
    title: { type: "string", description: "A short actionable headline." },
    body: { type: "string", description: "What goes wrong, when, and why — grounded in the quoted code." },
    fix: { type: "string", description: "One concrete repair step, without headings or code fences." },
    suggestion: { type: "string", description: "Replacement code for the anchored lines (optional)." },
    rule: { type: "string", description: "If a learned rule led to this finding, quote its exact rule text without scope or rationale." },
    evidence: { type: "string", description: "The exact code or lookup result that proves the defect." },
    quote: {
      type: "string",
      description:
        "The head-side code line(s) this finding is about, copied verbatim from the file (no diff markers or line numbers). The finding is anchored where this quote occurs and discarded when it occurs nowhere in the file.",
    },
  },
  required: ["path", "line", "severity", "category", "confidence", "title", "body", "evidence", "quote"],
} as const;

export const SUBMIT_REVIEW_TOOL: LlmToolDefinition = {
  name: SUBMIT_REVIEW,
  description:
    "Report your final findings for this review stage. Call it exactly once. An empty `findings` array is the right answer when nothing is provably wrong.",
  parameters: {
    type: "object",
    properties: {
      findings: { type: "array", items: FINDING_SCHEMA },
      summary: {
        type: "string",
        description:
          "Two or three neutral sentences on what this change does and which areas carry risk. Never describe a defect here: every defect belongs in `findings`, and this text is published even when a finding is dropped.",
      },
    },
    required: ["findings"],
  },
};

export const READ_FILE_TOOL: LlmToolDefinition = {
  name: "read_file",
  description:
    "Read lines of a repository file at the PR head (or base) revision. Use it to see code the diff and context do not show.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      startLine: { type: "integer", minimum: 1 },
      endLine: { type: "integer", minimum: 1 },
      revision: { type: "string", enum: ["head", "base"], description: "Default head." },
    },
    required: ["path"],
  },
};

export const SEARCH_FILES_TOOL: LlmToolDefinition = {
  name: "search_files",
  description: "Find a literal text fragment across the repository at the PR head. Returns matching lines with numbers.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Literal text (not a regex), at least 3 characters." },
      pathGlob: { type: "string", description: "Optional glob such as `src/**/*.ts`." },
      caseSensitive: { type: "boolean" },
    },
    required: ["query"],
  },
};

export const FIND_USAGES_TOOL: LlmToolDefinition = {
  name: "find_usages",
  description:
    "Find where an identifier is defined and referenced at the PR head (code only: strings and comments are ignored).",
  parameters: {
    type: "object",
    properties: {
      symbol: { type: "string", description: "Identifier, e.g. `createInvoice` or `Ledger.record`." },
      pathGlob: { type: "string" },
    },
    required: ["symbol"],
  },
};

export const LOOKUP_TOOLS: readonly LlmToolDefinition[] = [READ_FILE_TOOL, SEARCH_FILES_TOOL, FIND_USAGES_TOOL];

// ---------------------------------------------------------------------------------------------------------------
// submit_review parsing
// ---------------------------------------------------------------------------------------------------------------

export const MAX_FINDINGS_PER_SUBMISSION = 40;
const MAX_FINDING_BODY = 8_000;

export interface ParsedSubmission {
  ok: true;
  findings: DraftFinding[];
  summary?: string;
  /** Findings dropped or fields repaired, for the trace. */
  warnings: string[];
}

export interface RejectedSubmission {
  ok: false;
  error: string;
}

export type SubmissionResult = ParsedSubmission | RejectedSubmission;

export interface ParseSubmissionOptions {
  source: FindingSource;
  partIndex?: number;
  /** When set, findings on other paths are dropped (they cannot be anchored to this PR's diff). */
  allowedPaths?: ReadonlySet<string>;
}

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON.parse, then a few conservative repairs models commonly need (fences, trailing commas, prose around it). */
export function parseLooseJson(raw: string): unknown {
  const attempts: string[] = [];
  const trimmed = raw.trim();
  attempts.push(trimmed);
  const fenced = /^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```$/.exec(trimmed);
  if (fenced?.[1] !== undefined) attempts.push(fenced[1].trim());
  // Balanced objects first: prose after the JSON may itself contain braces.
  attempts.push(...jsonObjectsIn(trimmed));
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) attempts.push(trimmed.slice(first, last + 1));
  for (const candidate of [...attempts]) attempts.push(candidate.replace(/,\s*([}\]])/g, "$1"));
  for (const candidate of attempts) {
    if (candidate === "") continue;
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // next repair
    }
  }
  // Unescaped quotes or newlines in strings, or a tail cut off by the output cap.
  const repaired = repairJson(trimmed);
  if (repaired) return JSON.parse(repaired.text) as unknown;
  throw new SyntaxError("not valid JSON");
}

const SEVERITY_ALIASES: Readonly<Record<string, Severity>> = {
  blocker: "critical",
  severe: "critical",
  error: "high",
  major: "high",
  important: "high",
  warning: "medium",
  warn: "medium",
  moderate: "medium",
  minor: "low",
  nit: "info",
  nitpick: "info",
  note: "info",
  suggestion: "info",
};

function normalizeSeverity(value: unknown): { severity: Severity; repaired: boolean } {
  if (typeof value === "string") {
    const key = value.trim().toLowerCase();
    if ((SEVERITIES as readonly string[]).includes(key)) return { severity: key as Severity, repaired: false };
    const alias = SEVERITY_ALIASES[key];
    if (alias) return { severity: alias, repaired: true };
  }
  return { severity: "medium", repaired: true };
}

function normalizeConfidence(value: unknown): number {
  let n: number | null = null;
  if (typeof value === "number" && Number.isFinite(value)) n = value;
  else if (typeof value === "string") {
    const key = value.trim().toLowerCase().replace(/%$/, "");
    const named: Record<string, number> = { "very high": 0.95, high: 0.85, medium: 0.6, moderate: 0.6, low: 0.35 };
    if (named[key] !== undefined) n = named[key];
    else if (key !== "" && Number.isFinite(Number(key))) n = Number(key);
  }
  if (n === null) return 0.5;
  if (n > 1 && n <= 100) n /= 100;
  return Math.min(1, Math.max(0, n));
}

function toPositiveInt(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return null;
  const int = Math.trunc(n);
  return int >= 1 ? int : null;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const t = value.trim();
  return t === "" ? null : t;
}

function evidenceText(value: unknown): string | null {
  if (Array.isArray(value)) {
    const parts = value.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).filter((v) => v.trim() !== "");
    return parts.length > 0 ? parts.join("\n") : null;
  }
  if (isObject(value)) return JSON.stringify(value);
  return text(value);
}

/** Longest quote kept: enough for a few lines of code, never a whole file. */
export const MAX_QUOTE_CHARS = 1_200;

/** The verbatim quote: a string, or lines given as an array. Indentation is kept; only blank edges are trimmed. */
function quoteText(value: unknown): string | null {
  const raw = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").join("\n") : value;
  if (typeof raw !== "string") return null;
  const trimmed = raw.replace(/^\s*\n|\n\s*$/g, "").replace(/\s+$/, "");
  if (trimmed.trim() === "") return null;
  return trimmed.length > MAX_QUOTE_CHARS ? trimmed.slice(0, MAX_QUOTE_CHARS) : trimmed;
}

export function normalizeFindingPath(path: string): string {
  return path.trim().replace(/^\.\//, "").replace(/^[ab]\//, "").replace(/^\/+/, "");
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Validates one finding object; `null` (with a reason) when it cannot be used. */
function readFinding(raw: unknown, index: number, options: ParseSubmissionOptions, warnings: string[]): DraftFinding | null {
  if (!isObject(raw)) {
    warnings.push(`finding ${index}: not an object`);
    return null;
  }
  const rawPath = text(raw.path) ?? text(raw.file) ?? text(raw.filename);
  if (!rawPath) {
    warnings.push(`finding ${index}: missing path`);
    return null;
  }
  let path = normalizeFindingPath(rawPath);
  if (options.allowedPaths && !options.allowedPaths.has(path)) {
    const match = [...options.allowedPaths].find((p) => p.endsWith(`/${path}`));
    if (!match) {
      warnings.push(`finding ${index}: ${path} is not a file changed by this PR`);
      return null;
    }
    path = match;
  }
  const line = toPositiveInt(raw.line ?? raw.startLine ?? raw.start_line);
  if (line === null) {
    warnings.push(`finding ${index}: missing or invalid line`);
    return null;
  }
  const title = text(raw.title) ?? text(raw.summary);
  const body = text(raw.body) ?? text(raw.description) ?? text(raw.message);
  if (!title && !body) {
    warnings.push(`finding ${index}: no title or body`);
    return null;
  }
  const { severity, repaired } = normalizeSeverity(raw.severity);
  if (repaired) warnings.push(`finding ${index}: severity ${JSON.stringify(raw.severity ?? null)} read as ${severity}`);
  const finding: DraftFinding = {
    path,
    line,
    severity,
    category: clip((text(raw.category) ?? "correctness").toLowerCase(), 64),
    confidence: normalizeConfidence(raw.confidence),
    title: clip(title ?? (body ?? "").split("\n")[0] ?? "", 200),
    body: clip(body ?? title ?? "", MAX_FINDING_BODY),
    source: options.source,
  };
  const fix = text(raw.fix)?.replace(/\s+/g, " ");
  if (fix && fix.length <= 320 && !fix.includes("```") &&
      !/\*\*\s*suggested\s+fix\s*\*\*/i.test(finding.body) && !finding.body.replace(/\s+/g, " ").includes(fix)) {
    const suffix = `\n\n**Suggested fix** ${fix}`;
    finding.body = clip(finding.body, MAX_FINDING_BODY - suffix.length) + suffix;
  }
  const endLine = toPositiveInt(raw.endLine ?? raw.end_line);
  if (endLine !== null && endLine > line) finding.endLine = endLine;
  const suggestion = typeof raw.suggestion === "string" && raw.suggestion.trim() !== "" ? raw.suggestion : null;
  if (suggestion !== null) finding.suggestion = clip(suggestion, 8_000);
  if (typeof raw.rule === "string") finding.rule = raw.rule.trim();
  const evidence = evidenceText(raw.evidence);
  if (evidence !== null) finding.evidence = clip(evidence, 4_000);
  const quote = quoteText(raw.quote ?? raw.code ?? raw.snippet);
  if (quote !== null) finding.quote = quote;
  if (options.partIndex !== undefined) finding.partIndex = options.partIndex;
  return finding;
}

/**
 * Parses `submit_review` arguments (a raw JSON string or an already-decoded value).
 *
 * Forgiving where intent is unambiguous: JSON fences, trailing commas, numeric strings, severity synonyms, percent
 * confidences, `a/`/`b/` path prefixes. Individual unusable findings are dropped with a warning. The whole
 * submission is rejected (so the caller can degrade) when it is not JSON, has no `findings` array, or every finding it
 * carried was unusable.
 */
export function parseSubmitReview(raw: unknown, options: ParseSubmissionOptions): SubmissionResult {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = parseLooseJson(raw);
    } catch {
      return { ok: false, error: "submit_review arguments are not valid JSON" };
    }
  }
  if (Array.isArray(value)) value = { findings: value };
  if (!isObject(value)) return { ok: false, error: "submit_review arguments are not an object" };

  let list = value.findings;
  if (typeof list === "string") {
    try {
      list = parseLooseJson(list);
    } catch {
      return { ok: false, error: "submit_review `findings` is a string that is not JSON" };
    }
  }
  if (list === null) list = [];
  if (!Array.isArray(list)) return { ok: false, error: "submit_review has no `findings` array" };

  const warnings: string[] = [];
  if (list.length > MAX_FINDINGS_PER_SUBMISSION) {
    warnings.push(`kept the first ${MAX_FINDINGS_PER_SUBMISSION} of ${list.length} findings`);
    list = list.slice(0, MAX_FINDINGS_PER_SUBMISSION);
  }
  const entries = list as unknown[];
  const findings: DraftFinding[] = [];
  entries.forEach((entry, index) => {
    const finding = readFinding(entry, index, options, warnings);
    if (finding) findings.push(finding);
  });
  if (entries.length > 0 && findings.length === 0) {
    return { ok: false, error: `none of the ${entries.length} submitted findings was usable (${warnings.slice(0, 3).join("; ")})` };
  }
  const result: ParsedSubmission = { ok: true, findings, warnings };
  const summary = text(value.summary);
  if (summary) result.summary = clip(summary, 2_000);
  return result;
}

/**
 * Parses every `submit_review` payload of one answer and merges the usable ones. Malformed (non-JSON) payloads are
 * flagged so the caller can ask for a repair instead of degrading.
 */
export function parseSubmissionPayloads(payloads: readonly ToolPayload[], options: ParseSubmissionOptions): ParseResult<ParsedSubmission> {
  const parsed = payloads.map((p) => parseSubmitReview(p.raw, options));
  const good = parsed.filter((p): p is ParsedSubmission => p.ok);
  if (good.length === 0) {
    const errors = parsed.map((p) => (p.ok ? "" : p.error));
    return {
      ok: false,
      error: errors[0] || "submit_review call was empty",
      malformed: errors.length > 0 && errors.every((e) => /not valid JSON|not an object|is a string that is not JSON/.test(e)),
    };
  }
  const merged: ParsedSubmission = { ok: true, findings: good.flatMap((p) => p.findings), warnings: good.flatMap((p) => p.warnings) };
  const source = payloads[0]?.source;
  if (source !== undefined && source !== "tool_call") merged.warnings.unshift(`submission recovered from ${source.replace("_", " ")}`);
  if (payloads.some((p) => p.repaired === "truncated")) {
    merged.warnings.unshift("submit_review arguments were cut off by the output cap; the incomplete last entry was dropped");
  } else if (payloads.some((p) => p.repaired === "syntax")) {
    merged.warnings.unshift("submit_review arguments were invalid JSON (unescaped quotes or newlines) and were repaired");
  }
  const summary = good.map((p) => p.summary).find((s) => s !== undefined);
  if (summary !== undefined) merged.summary = summary;
  return { ok: true, value: merged };
}

/**
 * Reads the submission out of a completed call: every `submit_review` tool call (merged), else a JSON object in the
 * text body. `null` when the call submitted nothing at all.
 */
export function extractSubmission(
  call: { toolCalls: readonly LlmToolCall[]; text: string; reasoning?: string },
  options: ParseSubmissionOptions,
): SubmissionResult | null {
  const payloads = toolPayloads({ toolCalls: call.toolCalls, text: call.text, reasoning: call.reasoning ?? "" }, SUBMIT_REVIEW, "findings");
  if (payloads.length === 0) return null;
  const parsed = parseSubmissionPayloads(payloads, options);
  return parsed.ok ? parsed.value : { ok: false, error: parsed.error };
}
