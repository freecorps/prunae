/**
 * Shared types for the provider-neutral streaming LLM client.
 *
 * Everything here is plain data so it can be persisted to R2 traces or Durable Object rows as-is.
 */

/**
 * Normalized token counters. Structurally identical to `TokenUsage` in `@freecorps/prunae-core`, so results can be
 * handed straight to `estimateUsage()`.
 *
 * - `inputTokens` counts every prompt token, cached ones included.
 * - `cachedInputTokens` is the subset of `inputTokens` served from a prompt cache.
 * - `outputTokens` counts every generated token, reasoning included.
 * - `reasoningTokens` is the subset of `outputTokens` spent on thinking, when the provider reports it.
 */
export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  /** Additional input-token equivalents for cache writes, used only for pricing. */
  cacheWritePremiumTokens?: number;
  outputTokens: number;
  reasoningTokens: number;
}

/** `"none"` for mechanical calls that must never spend thinking tokens, `"thinking"` for judgement calls. */
export type ReasoningMode = "none" | "thinking";

/** Reasoning levels, ordered from cheapest to most expensive. */
export type ReasoningLevel = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const REASONING_LEVEL_ORDER: readonly ReasoningLevel[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Wire protocol spoken by an endpoint. */
export type LlmProtocol = "openai-chat" | "anthropic-messages";

export interface LlmToolDefinition {
  name: string;
  description?: string;
  /** JSON Schema for the tool's arguments. */
  parameters: Record<string, unknown>;
}

export type LlmToolChoice = "auto" | "none" | "required" | { name: string };

export interface LlmToolCall {
  id: string;
  name: string;
  /** Raw JSON arguments exactly as the model produced them (`"{}"` when empty). Use `parseToolArguments()`. */
  arguments: string;
}

export type LlmMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string; cachePrefixChars?: number }
  | {
      role: "assistant";
      content: string;
      toolCalls?: readonly LlmToolCall[];
      /** Reasoning text from the turn that produced these tool calls (echoed back where the provider requires it). */
      reasoning?: string;
      /** Anthropic thinking-block signature; required to replay a thinking block. */
      reasoningSignature?: string;
    }
  | { role: "tool"; toolCallId: string; content: string; isError?: boolean };

export type LlmFinishReason = "stop" | "tool_calls" | "length" | "content_filter" | "refusal" | "unknown";

/** Incremental output, delivered only for the winning stream. */
export type LlmStreamDelta =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool_call"; index: number; id?: string; name?: string; argumentsDelta: string };

/** A fully assembled completion. */
export interface LlmCompletion {
  text: string;
  reasoning: string;
  reasoningSignature?: string;
  toolCalls: LlmToolCall[];
  usage: TokenUsage;
  finishReason: LlmFinishReason;
  /** The provider's own finish/stop reason string. */
  rawFinishReason?: string;
  /** Model id reported by the provider. */
  model?: string;
  responseId?: string;
}
