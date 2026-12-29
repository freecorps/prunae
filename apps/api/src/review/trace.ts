/**
 * R2 layout and trace archiving for the staged review.
 *
 * ```text
 * diffs/<org>/<repo>/<pr>/<headSha>.diff               raw unified diff (r2DiffKey)
 * traces/<org>/<reviewId>/prepare.json                 PR facts, files, parts, Context Pack diagnostics
 * traces/<org>/<reviewId>/parts/<i>/input.json         what part i's prompts are built from (diff + Context Pack)
 * traces/<org>/<reviewId>/parts/<i>/trace.json         part i's calls, lookup evidence, outcome
 * traces/<org>/<reviewId>/passes/<kind>/input.json     PR map / security digest
 * traces/<org>/<reviewId>/passes/<kind>/trace.json     side-pass calls and outcome
 * traces/<org>/<reviewId>/trace.json                   the whole stage trace (r2TraceKey)
 * traces/<org>/<reviewId>/gates.json                   evidence-gate outcome of every draft
 * ```
 *
 * Everything is redacted before it is written: credentials never reach R2 even when a model echoes one back.
 */
import type { GateSummary } from "@freecorps/prunae-core";
import { redactSecrets as redactGitHub } from "../github/client.ts";
import { redactSecrets as redactLlm } from "../llm/errors.ts";

const seg = (value: string | number) => encodeURIComponent(String(value));

export function orgKeyOfShard(shard: string): string {
  return shard.startsWith("org:") ? shard.slice(4) : shard.replace(/:/g, "_");
}

export function diffKey(org: string, repo: string, prNumber: number, headSha: string): string {
  return `diffs/${seg(org)}/${seg(repo)}/${seg(prNumber)}/${seg(headSha)}.diff`;
}

export function traceBase(org: string, reviewId: string): string {
  return `traces/${seg(org)}/${seg(reviewId)}`;
}

export function traceKey(org: string, reviewId: string): string {
  return `${traceBase(org, reviewId)}/trace.json`;
}

export function prepareTraceKey(org: string, reviewId: string): string {
  return `${traceBase(org, reviewId)}/prepare.json`;
}

export function partInputKey(org: string, reviewId: string, partIndex: number): string {
  return `${traceBase(org, reviewId)}/parts/${partIndex}/input.json`;
}

export function partTraceKey(org: string, reviewId: string, partIndex: number): string {
  return `${traceBase(org, reviewId)}/parts/${partIndex}/trace.json`;
}

export function passInputKey(org: string, reviewId: string, kind: string): string {
  return `${traceBase(org, reviewId)}/passes/${seg(kind)}/input.json`;
}

export function passTraceKey(org: string, reviewId: string, kind: string): string {
  return `${traceBase(org, reviewId)}/passes/${seg(kind)}/trace.json`;
}

const SECRET_KEY = /^(?:authorization|x-api-key|api[-_]?key|apikey|token|access[-_]?token|secret|password|private[-_]?key|cf-aig-authorization)$/i;

const EXTRA_PATTERNS: readonly [RegExp, string][] = [
  [/\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
];

/** Redacts one string with every known credential pattern. */
export function redactText(text: string): string {
  let out = redactLlm(redactGitHub(text));
  for (const [pattern, replacement] of EXTRA_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Deep copy with every string redacted and secret-named fields blanked. */
export function redactDeep<T>(value: T): T {
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === "string") return key !== undefined && SECRET_KEY.test(key) ? "[redacted]" : redactText(v);
    if (Array.isArray(v)) return v.map((item) => walk(item));
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
        if (item === undefined) continue;
        out[k] = walk(item, k);
      }
      return out;
    }
    return v;
  };
  return walk(value) as T;
}

export async function putJson(bucket: R2Bucket, key: string, value: unknown, redact = true): Promise<void> {
  await bucket.put(key, JSON.stringify(redact ? redactDeep(value) : value), {
    httpMetadata: { contentType: "application/json" },
  });
}

export async function getJson<T>(bucket: R2Bucket, key: string): Promise<T | null> {
  const object = await bucket.get(key);
  if (!object) return null;
  return (await object.json()) as T;
}

/** `stage_left_out` diagnostic for a side pass that did not finish. */
export interface StageLeftOut {
  code: "stage_left_out";
  stage: "system_pass" | "security_pass";
  reason: string;
}

export interface ReviewDiagnostics {
  parts: { total: number; completed: number; degraded: number; failed: number; hedged: number };
  lookups: { calls: number; tokens: number };
  findingsDrafted: number;
  filesChanged: number;
  filesReviewed: number;
  filesSkipped: number;
  filesExcluded: { path: string; reason: string }[];
  stageLeftOut: StageLeftOut[];
  sidePasses: { stage: "system_pass" | "security_pass"; status: "completed" | "left_out" | "not_run"; reason?: string }[];
  warnings: string[];
  /** Follow-up round reviewed only `fromSha...toSha` (the commits pushed since the last completed review). */
  incremental?: { fromSha: string; toSha: string };
  /** Follow-up round that had to fall back to the full PR diff. */
  incrementalFallback?: IncrementalFallback;
  /** What made the previous round incomplete (`prior_incomplete`). */
  incrementalFallbackDetail?: string;
  /** Why stages fell back, aggregated per stage, so production failures are explainable. */
  fallbacks?: StageFallbacks;
  /** Deterministic secret-scanner hits drafted before any LLM call. */
  secretsDetected?: number;
  /** Evidence gates between drafting and critique: drafts checked, dropped per reason, re-anchored, unanchored. */
  gates?: GateSummary & { threadsResolved?: number; notices?: string[] };
}

/**
 * Fallback reason codes per stage: `length` (output cap reached, usually by reasoning), `no_tool_call`, `parse_error`,
 * `inconclusive`, `timeout`, `transient`, `budget`, … counted per part.
 */
export interface StageFallbacks {
  /** First fallback reason of every degraded part. */
  partsDegraded: Record<string, number>;
  /** Final failure reason of every failed part. */
  partsFailed: Record<string, number>;
  /** Side passes that completed degraded: the first pass failed and the fast pass answered, or the answer was cut off. */
  sidePassesDegraded: { stage: "system_pass" | "security_pass"; code: string; reason: string }[];
  /** Submissions read from something other than a proper tool call (`markup`, `text_json`, `repair`, …). */
  recovered: Record<string, number>;
}

/**
 * Why a follow-up round reviewed the full PR diff: the last reviewed head is no longer an ancestor of the new head
 * (force-push / rebase, or the old commit is gone), the comparison itself failed, or the previous round was incomplete
 * (degraded or failed parts, critique batches without grades, withheld drafts), so its files never got a full read.
 * `base_changed`: the pull request targets a base that does not continue the reviewed one, so its diff may hold changes
 * no round has seen.
 */
export type IncrementalFallback = "force_push" | "base_changed" | "compare_failed" | "compare_limit" | "compare_unavailable" | "prior_incomplete";
