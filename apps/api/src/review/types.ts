/**
 * Plain-data types shared by the staged review stages. Everything here is JSON-serializable so it can be journaled by
 * the Workflow, persisted to Durable Object rows, or archived to R2 traces as-is.
 */
import type { Severity } from "@freecorps/prunae-core";
import type { LlmFinishReason, ReasoningMode, TokenUsage } from "../llm/types.ts";

/** Where a draft finding came from. */
export type FindingSource = "review_part" | "system_pass" | "security_pass";

/** One candidate finding produced by a reviewing stage, before self-critique (#17). */
export interface DraftFinding {
  path: string;
  /** Head-side (`RIGHT`) line the finding anchors to. */
  line: number;
  endLine?: number;
  severity: Severity;
  category: string;
  /** 0..1, the model's own confidence. */
  confidence: number;
  title: string;
  body: string;
  suggestion?: string;
  /** What the model says proves the finding (quoted code, lookup results it relied on). */
  rule?: string;
  evidence?: string;
  /** Verbatim head-side code the finding is about; the evidence gates re-anchor `line` to it. */
  quote?: string;
  source: FindingSource;
  partIndex?: number;
  /** The generation pass of a part that drafted it (`logic`, `state`, `intent`, `ui#1`, …); trace and eval only. */
  pass?: string;
}

/** PR facts every prompt carries. */
export interface PullRequestFacts {
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  description: string;
  baseSha: string;
  headSha: string;
}

/** Usage-ledger stages written by the reviewing and critiquing stages. */
export type ReviewLlmStage = "review_part" | "review_part_degraded" | "system_pass" | "security_pass" | "critique";

/** One LLM call as it lands in the trace (redacted before archiving). */
export interface LlmCallTrace {
  label: string;
  stage: ReviewLlmStage;
  model: string;
  reasoningMode: ReasoningMode;
  toolNames: string[];
  deadlineMs: number;
  hedgeAfterMs?: number;
  ok: boolean;
  errorCategory?: string;
  error?: string;
  hedged: boolean;
  attempts: number;
  latencyMs: number;
  /** Part of `latencyMs` spent waiting for an endpoint slot. */
  queuedMs?: number;
  finishReason?: LlmFinishReason;
  usage?: TokenUsage;
  /** Tool calls the model made, with raw arguments. */
  toolCalls?: { id: string; name: string; arguments: string }[];
  text?: string;
  reasoning?: string;
  /** The request messages exactly as sent. */
  messages: unknown[];
}
