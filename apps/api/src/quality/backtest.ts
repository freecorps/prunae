/**
 * Paired A/B backtests over R2-archived PR fixtures (freecorps/prunae#26).
 *
 * ```text
 * fixtures/<org>/<fixtureId>/fixture.json            sanitized diff + file snapshot subset + ground truth
 * backtests/<org>/<runId>/arms/<fixtureId>/<a|b>.json one arm's replay of one fixture (findings, cost, latency)
 * backtests/<org>/<runId>/report.json                 the full paired report (r2ReportKey)
 * ```
 *
 * A fixture is written once and never changes, so two arms (and two runs months apart) replay byte-identical input.
 * Only metadata, scorecards and these keys live in the org's SQLite shard.
 *
 * By default an arm replays a fixture with one submit-only call to the review model (`DEGRADED_SYSTEM_PROMPT`, the pipeline's
 * single-pass prompt) at the arm's reasoning effort. Tests and future adapters replace the whole arm with
 * `setQualityRuntime({ runArm })`, or only the LLM transport with the review runtime's `llmFetch`.
 */
import { chunkDiffFiles, filterDiffFiles, parseUnifiedDiff, renderReviewPart, diffFilePath, SEVERITIES, type QualityFinding, type Severity } from "@freecorps/prunae-core";
import type { LlmRequest, LlmResult } from "../llm/client.ts";
import { DEGRADED_SYSTEM_PROMPT, buildDegradedUserMessage } from "../review/prompts.ts";
import { SUBMIT_REVIEW, SUBMIT_REVIEW_TOOL, extractSubmission } from "../review/tools.ts";
import { redactText } from "../review/trace.ts";

const seg = (value: string | number) => encodeURIComponent(String(value));

// ---------------------------------------------------------------------------------------------------------------
// R2 layout
// ---------------------------------------------------------------------------------------------------------------

export function fixtureKey(org: string, fixtureId: string): string {
  return `fixtures/${seg(org)}/${seg(fixtureId)}/fixture.json`;
}

export function backtestBase(org: string, runId: string): string {
  return `backtests/${seg(org)}/${seg(runId)}`;
}

export function armResultKey(org: string, runId: string, fixtureId: string, arm: "a" | "b"): string {
  return `${backtestBase(org, runId)}/arms/${seg(fixtureId)}/${arm}.json`;
}

export function backtestReportKey(org: string, runId: string): string {
  return `${backtestBase(org, runId)}/report.json`;
}

/** The event an arm's settle sends to the run's workflow. */
export function armEventName(fixtureRowId: string, arm: "a" | "b"): string {
  return `arm:${fixtureRowId}:${arm}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------

export const FIXTURE_LIMITS = {
  diffBytes: 512 * 1024,
  files: 40,
  fileBytes: 64 * 1024,
  groundTruth: 200,
} as const;

export interface GroundTruthFinding {
  id: string;
  path: string;
  line: number;
  endLine?: number;
  severity: Severity;
  category: string;
  title: string;
  body?: string;
}

export interface FixtureFile {
  path: string;
  content: string;
}

/** `fixture.json`. */
export interface BacktestFixtureBundle {
  version: 1;
  fixtureId: string;
  name: string;
  repoFullName: string;
  prNumber: number;
  title: string;
  headSha: string;
  baseSha?: string;
  diff: string;
  files: FixtureFile[];
  groundTruth: GroundTruthFinding[];
  createdAt: number;
  /** What sanitization dropped or clipped. */
  notes: string[];
}

export interface FixtureInput {
  name?: string;
  repoFullName: string;
  prNumber: number;
  title?: string;
  headSha: string;
  baseSha?: string;
  diff: string;
  files?: FixtureFile[];
  groundTruth: {
    path: string;
    line: number;
    endLine?: number;
    severity?: string;
    category?: string;
    title: string;
    body?: string;
  }[];
}

/** Files never archived, whatever the caller sends: credentials and key material. */
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.npmrc|\.pypirc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|[^/]*\.(?:pem|key|p12|pfx|jks|keystore))$/i;

function clipBytes(text: string, max: number): { text: string; clipped: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return { text, clipped: false };
  return { text: new TextDecoder().decode(bytes.slice(0, max)).replace(/�+$/, ""), clipped: true };
}

function cleanPath(path: string): string {
  return path.trim().replace(/^\.?\/+/, "").replace(/^[ab]\//, "");
}

export class FixtureValidationError extends Error {
  override name = "FixtureValidationError";
}

/**
 * The bundle archived for a fixture: every text redacted (credentials never reach R2), sensitive files dropped, sizes
 * capped. Throws `FixtureValidationError` for input that cannot make a fixture.
 */
export function sanitizeFixture(input: FixtureInput, fixtureId: string, createdAt: number): BacktestFixtureBundle {
  const repoFullName = input.repoFullName.trim().toLowerCase();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoFullName)) throw new FixtureValidationError("repoFullName must look like owner/name");
  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) throw new FixtureValidationError("prNumber must be a positive integer");
  if (!/^[0-9a-f]{7,64}$/i.test(input.headSha.trim())) throw new FixtureValidationError("headSha must be a commit SHA");
  if (input.diff.trim() === "") throw new FixtureValidationError("the fixture needs a non-empty diff");
  const notes: string[] = [];

  const diff = clipBytes(redactText(input.diff), FIXTURE_LIMITS.diffBytes);
  if (diff.clipped) notes.push(`diff clipped to ${FIXTURE_LIMITS.diffBytes} bytes`);
  if (parseUnifiedDiff(diff.text).length === 0) throw new FixtureValidationError("the diff has no file sections");

  const files: FixtureFile[] = [];
  for (const file of input.files ?? []) {
    const path = cleanPath(file.path);
    if (path === "" || path.split("/").includes("..")) {
      notes.push(`dropped file with an invalid path`);
      continue;
    }
    if (SENSITIVE_PATH.test(path)) {
      notes.push(`dropped sensitive file ${path}`);
      continue;
    }
    if (files.length >= FIXTURE_LIMITS.files) {
      notes.push(`kept the first ${FIXTURE_LIMITS.files} files`);
      break;
    }
    const content = clipBytes(redactText(file.content), FIXTURE_LIMITS.fileBytes);
    if (content.clipped) notes.push(`${path} clipped to ${FIXTURE_LIMITS.fileBytes} bytes`);
    files.push({ path, content: content.text });
  }

  const groundTruth: GroundTruthFinding[] = input.groundTruth.slice(0, FIXTURE_LIMITS.groundTruth).map((g, i) => {
    const path = cleanPath(g.path);
    if (path === "") throw new FixtureValidationError(`ground truth #${i + 1} has no path`);
    if (!Number.isInteger(g.line) || g.line <= 0) throw new FixtureValidationError(`ground truth #${i + 1} needs a positive line`);
    const title = redactText(g.title).replace(/\s+/g, " ").trim().slice(0, 300);
    if (title === "") throw new FixtureValidationError(`ground truth #${i + 1} needs a title`);
    const severity = (SEVERITIES as readonly string[]).includes(g.severity ?? "") ? (g.severity as Severity) : "medium";
    const body = g.body?.trim() ? redactText(g.body).slice(0, 2_000) : undefined;
    return {
      id: `gt${i + 1}`,
      path,
      line: g.line,
      ...(g.endLine !== undefined && g.endLine > g.line ? { endLine: g.endLine } : {}),
      severity,
      category: (g.category ?? "correctness").trim().toLowerCase() || "correctness",
      title,
      ...(body !== undefined ? { body } : {}),
    };
  });
  if (input.groundTruth.length > FIXTURE_LIMITS.groundTruth) notes.push(`kept the first ${FIXTURE_LIMITS.groundTruth} ground-truth findings`);

  const title = redactText(input.title ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const name = (input.name?.trim() || `${repoFullName}#${input.prNumber}`).slice(0, 120);
  return {
    version: 1,
    fixtureId,
    name,
    repoFullName,
    prNumber: input.prNumber,
    title: title || name,
    headSha: input.headSha.trim().toLowerCase(),
    ...(input.baseSha?.trim() ? { baseSha: input.baseSha.trim().toLowerCase() } : {}),
    diff: diff.text,
    files,
    groundTruth,
    createdAt,
    notes,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Arms
// ---------------------------------------------------------------------------------------------------------------

export type BacktestReasoning = "none" | "low" | "medium" | "high";

export interface BacktestArmConfig {
  label: string;
  model: string;
  reasoning: BacktestReasoning;
  promptRevision: string;
  pipeline?: "single" | "staged";
  /** Staged pipeline only: reasoning of the self-critique stage (defaults to `reasoning`). */
  critiqueReasoning?: BacktestReasoning;
  /** Staged pipeline only: model of the verification stage (defaults to `model`). */
  critiqueModel?: string;
}

/** Two arms are the same experiment when model, reasoning, prompt revision and pipeline agree (and, for staged arms, critique reasoning). */
export function sameArmConfig(a: BacktestArmConfig, b: BacktestArmConfig): boolean {
  const pipeline = a.pipeline ?? "single";
  if (a.model.trim() !== b.model.trim() || a.reasoning !== b.reasoning || a.promptRevision.trim() !== b.promptRevision.trim() || pipeline !== (b.pipeline ?? "single")) return false;
  return (
    pipeline === "single" ||
    ((a.critiqueReasoning ?? a.reasoning) === (b.critiqueReasoning ?? b.reasoning) && (a.critiqueModel ?? a.model).trim() === (b.critiqueModel ?? b.model).trim())
  );
}

export interface ArmFinding extends QualityFinding {
  path: string;
  line: number;
  severity: Severity;
  category: string;
  title: string;
  body: string;
  confidence: number;
  /** The generation pass that drafted it (drafts only). */
  pass?: string;
}

export interface ArmRunInput {
  /** Accumulated while running so an interrupted replay can archive its progress. */
  progressNotes?: string[];
  arm: "a" | "b";
  config: BacktestArmConfig;
  fixture: BacktestFixtureBundle;
  /** Sends one completion (usage is recorded by the caller under stage `backtest`). */
  complete: (request: LlmRequest) => Promise<LlmResult>;
  /** Receives every pre-critique draft (staged runner), so generation can be scored apart from critique. */
  onDrafts?: (drafts: readonly ArmFinding[]) => void;
  /** Receives the drafts that passed the evidence gates (re-anchored by their quotes), before critique. */
  onGatedDrafts?: (drafts: readonly ArmFinding[]) => void;
  /** Stop after the reviewing stage and the evidence gates: no critique, no findings (the offline eval's `--drafts-only`). */
  draftsOnly?: boolean;
}

export interface ArmRunOutput {
  findings: ArmFinding[];
  /** Model latency; the caller measures wall time when omitted. */
  latencyMs?: number;
  /** Cost the runner accounted itself (an adapter that makes no `complete` call). */
  usd?: number;
  planCredits?: number;
  notes?: string[];
}

export type ArmRunner = (input: ArmRunInput) => Promise<ArmRunOutput>;

export interface QualityRuntime {
  /** Replaces the default single-call arm. */
  runArm?: ArmRunner;
  /** How long the workflow waits for one arm before it is counted as failed (default 30 min). */
  armTimeoutMs?: number;
}

const REGISTRY = Symbol.for("prunae.quality.runtime");
type Registry = { [REGISTRY]?: QualityRuntime };

/** Installs (or with `null`, clears) Quality Lab overrides for this isolate. */
export function setQualityRuntime(runtime: QualityRuntime | null): void {
  const g = globalThis as Registry;
  if (runtime === null) delete g[REGISTRY];
  else g[REGISTRY] = runtime;
}

export function getQualityRuntime(): QualityRuntime {
  return (globalThis as Registry)[REGISTRY] ?? {};
}

const FILE_CONTEXT_BYTES = 24 * 1024;

/** The arm's request: the fixture's whole diff as one part, its file snapshot as context, `submit_review` only. */
export function armRequest(config: BacktestArmConfig, fixture: BacktestFixtureBundle, maxOutputTokens = 4_000): LlmRequest {
  const parsed = parseUnifiedDiff(fixture.diff);
  const kept = filterDiffFiles(parsed).kept;
  const parts = chunkDiffFiles(kept, { maxPartTokens: 1_000_000 });
  const diff = parts.map(renderReviewPart).join("");
  let used = 0;
  const context = fixture.files
    .filter((f) => {
      used += f.content.length;
      return used <= FILE_CONTEXT_BYTES;
    })
    .map((f) => `<file path="${f.path}">\n${f.content.trimEnd()}\n</file>`)
    .join("\n");
  const [owner = "", repo = ""] = fixture.repoFullName.split("/");
  const user = buildDegradedUserMessage(
    {
      pr: { owner, repo, number: fixture.prNumber, title: fixture.title, author: "backtest", description: "", baseSha: fixture.baseSha ?? "", headSha: fixture.headSha },
      partIndex: 0,
      totalParts: 1,
      files: kept.map(diffFilePath),
      diff,
      context,
    },
    "",
  );
  return {
    model: config.model,
    messages: [
      { role: "system", content: DEGRADED_SYSTEM_PROMPT },
      { role: "user", content: user },
    ],
    reasoningMode: config.reasoning === "none" ? "none" : "thinking",
    ...(config.reasoning !== "none" ? { reasoningEffort: config.reasoning } : {}),
    tools: [SUBMIT_REVIEW_TOOL],
    toolChoice: { name: SUBMIT_REVIEW },
    maxOutputTokens,
    temperature: 0,
  };
}

/** The default arm: one submit-only call, its findings parsed like the pipeline parses them. */
export const defaultArmRunner: ArmRunner = async ({ config, fixture, complete }) => {
  const result = await complete(armRequest(config, fixture));
  const paths = new Set(parseUnifiedDiff(fixture.diff).map(diffFilePath));
  const parsed = extractSubmission(result, { source: "review_part", partIndex: 0, allowedPaths: paths });
  if (parsed === null) throw new Error("the model did not call submit_review");
  if (!parsed.ok) throw new Error(parsed.error);
  return {
    findings: parsed.findings.map((f) => ({
      path: f.path,
      line: f.line,
      ...(f.endLine !== undefined ? { endLine: f.endLine } : {}),
      severity: f.severity,
      category: f.category,
      title: f.title,
      body: f.body,
      confidence: f.confidence,
    })),
    latencyMs: result.latencyMs,
    notes: parsed.warnings,
  };
};

/** What an arm's settle carries back (small: it is journaled and written onto the run row). */
export interface ArmSummary {
  error?: string;
  found: number;
  matched: number;
  latencyMs: number;
  usd: number;
  planCredits: number;
}

/** `arms/<fixtureId>/<arm>.json`. */
export interface ArmResultRecord extends ArmSummary {
  arm: "a" | "b";
  fixtureId: string;
  fixtureRowId: string;
  config: BacktestArmConfig;
  findings: ArmFinding[];
  notes: string[];
  completedAt: number;
}
