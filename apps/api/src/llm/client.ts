/**
 * Unified streaming LLM client for `workerd`: standard `fetch`, Web Streams and `AbortController` only.
 *
 * One call = one streamed completion, with:
 * - per-call `reasoningMode` enforcement (`"none"` never asks for thinking tokens),
 * - stream hedging (a duplicate request when the first SSE event is late; first stream to emit wins and the sibling
 *   is aborted),
 * - a hard wall-clock deadline whose timer is always cleared,
 * - typed `LlmError`s (see `errors.ts`).
 */
import { classifyHttpError, classifyStreamError, isLlmError, LlmError, parseError, timeoutError } from "./errors.ts";
import {
  effectiveOutputCap,
  effectiveProtocol,
  endpointModel,
  getPreset,
  resolveBaseUrl,
  resolveModelProfile,
  resolveReasoningLevel,
  type LlmEndpointConfig,
  type ResolvedModelProfile,
} from "./presets.ts";
import { AnthropicStreamAccumulator, OpenAiStreamAccumulator, SseParser, type StreamAccumulator } from "./sse.ts";
import type {
  LlmCompletion,
  LlmMessage,
  LlmProtocol,
  LlmStreamDelta,
  LlmToolCall,
  LlmToolChoice,
  LlmToolDefinition,
  ReasoningLevel,
  ReasoningMode,
  TokenUsage,
} from "./types.ts";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface LlmRequest {
  model: string;
  messages: readonly LlmMessage[];
  /** `"none"` for mechanical calls (never spends thinking tokens), `"thinking"` for judgement calls. */
  reasoningMode: ReasoningMode;
  /** Desired depth in `"thinking"` mode; clamped to what the model honors. Defaults to `"high"`. */
  reasoningEffort?: ReasoningLevel;
  tools?: readonly LlmToolDefinition[];
  toolChoice?: LlmToolChoice;
  parallelToolCalls?: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  /** Launch one duplicate request when no SSE event has arrived after this many ms. */
  hedgeAfterMs?: number;
  /** Abort a stream that stops emitting SSE chunks for this many ms after headers arrive. */
  idleTimeoutMs?: number;
  /**
   * Idle limit until the first SSE event arrives (prompt prefill, or a gateway that holds the stream while the model
   * thinks). Defaults to `idleTimeoutMs`; the deadline and hedging still bound the wait.
   */
  firstEventTimeoutMs?: number;
  /** Hard wall-clock deadline for the whole call, hedge included. */
  deadlineMs?: number;
  /**
   * Time left for waiting for an endpoint slot and running, together. With it, a full endpoint delays the call without
   * eating into `deadlineMs`, which then bounds the run alone. Read by the slot governor (`governedStream`), not here.
   */
  admissionMs?: number;
  /** Caller cancellation; aborting rejects with the signal's reason. */
  signal?: AbortSignal;
  /** Incremental output from the winning stream. */
  onDelta?: (delta: LlmStreamDelta) => void;
  /** Extra provider-specific body fields. They cannot override the reasoning controls. */
  extraBody?: Readonly<Record<string, unknown>>;
}

export interface LlmResult extends LlmCompletion {
  /** A duplicate request was launched because the first stream was slow to emit. */
  hedged: boolean;
  /** Which request produced this result. */
  winner: "primary" | "hedge";
  /** Number of HTTP requests made (1, or 2 when hedged). */
  attempts: number;
  latencyMs: number;
  /** Time spent waiting for an endpoint slot before the call started (not in `latencyMs`). */
  queuedMs?: number;
  /** Time from the call starting to the winning stream's first SSE event. */
  firstEventMs: number;
  provider: LlmEndpointConfig["provider"];
  protocol: LlmProtocol;
  /** Reasoning level actually requested from the provider, if any. */
  reasoningEffort?: ReasoningLevel;
}

export interface LlmHttpRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  protocol: LlmProtocol;
  reasoningEffort?: ReasoningLevel;
}

export interface LlmClientOptions {
  /** A duplicate transport must have a free slot of its own. */
  tryHedge?: () => Promise<boolean>;
  onFirstEvent?: () => void;
  endpoint: LlmEndpointConfig;
  /** Injectable transport (tests, service bindings). Defaults to the global `fetch`. */
  fetch?: FetchLike;
  now?: () => number;
}

export interface LlmClient {
  readonly endpoint: LlmEndpointConfig;
  stream(request: LlmRequest): Promise<LlmResult>;
}

export function createLlmClient(options: LlmClientOptions): LlmClient {
  return {
    endpoint: options.endpoint,
    stream: (request) => streamLlm(options, request),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------------------------------------------

const ANTHROPIC_EFFORTS: readonly ReasoningLevel[] = ["low", "medium", "high", "xhigh", "max"];
const BUDGET_BY_LEVEL: Partial<Record<ReasoningLevel, number>> = {
  minimal: 1024,
  low: 4096,
  medium: 8192,
  high: 16_384,
  xhigh: 32_000,
  max: 48_000,
};

function parseArgumentsObject(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Parses a tool call's JSON arguments, throwing `parse_error` when the model produced invalid JSON. */
export function parseToolArguments<T = unknown>(call: LlmToolCall): T {
  try {
    return JSON.parse(call.arguments) as T;
  } catch (cause) {
    throw parseError(`Tool call "${call.name}" (${call.id}) has invalid JSON arguments`, cause);
  }
}

function toOpenAiMessages(messages: readonly LlmMessage[], echoReasoning: boolean): unknown[] {
  return messages.map((message) => {
    switch (message.role) {
      case "system":
      case "user":
        return { role: message.role, content: message.content };
      case "tool":
        return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
      case "assistant": {
        const out: Record<string, unknown> = { role: "assistant" };
        const calls = message.toolCalls ?? [];
        out.content = message.content === "" && calls.length > 0 ? null : message.content;
        if (calls.length > 0) {
          out.tool_calls = calls.map((call) => ({
            id: call.id,
            type: "function",
            function: { name: call.name, arguments: call.arguments },
          }));
        }
        if (echoReasoning && message.reasoning) out.reasoning_content = message.reasoning;
        return out;
      }
    }
  });
}

function buildOpenAiBody(
  endpoint: LlmEndpointConfig,
  request: LlmRequest,
  profile: ResolvedModelProfile,
): { body: Record<string, unknown>; reasoningEffort?: ReasoningLevel } {
  const preset = getPreset(endpoint.provider);
  const body: Record<string, unknown> = { ...(request.extraBody ?? {}) };
  body.model = request.model;
  body.messages = toOpenAiMessages(request.messages, preset.echoReasoningContent);
  body.stream = true;
  body.stream_options = { include_usage: true };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        ...(tool.description === undefined ? {} : { description: tool.description }),
        parameters: tool.parameters,
      },
    }));
    if (request.parallelToolCalls !== undefined) body.parallel_tool_calls = request.parallelToolCalls;
  }
  if (request.toolChoice !== undefined) {
    body.tool_choice =
      typeof request.toolChoice === "string"
        ? request.toolChoice
        : { type: "function", function: { name: request.toolChoice.name } };
  }

  // Reasoning controls are applied last so `extraBody` can never re-enable thinking on a mechanical call.
  delete body.reasoning_effort;
  delete body.reasoning;
  const reasoningEffort = resolveReasoningLevel(profile.reasoningLevels, request.reasoningMode, request.reasoningEffort);
  if (reasoningEffort !== undefined) body.reasoning_effort = reasoningEffort;
  // The cap is model-aware: where reasoning counts against it, a thinking call gets room to think and still answer.
  if (request.maxOutputTokens !== undefined) {
    const thinking = reasoningEffort !== undefined && reasoningEffort !== "none";
    body[preset.maxTokensField] = effectiveOutputCap(endpoint, request.model, request.maxOutputTokens, thinking);
  }
  return reasoningEffort === undefined ? { body } : { body, reasoningEffort };
}

type AnthropicBlock = Record<string, unknown>;

function toAnthropicMessages(messages: readonly LlmMessage[], cache: boolean): { system: string; messages: unknown[] } {
  const system: string[] = [];
  const out: { role: "user" | "assistant"; content: AnthropicBlock[] }[] = [];
  const append = (role: "user" | "assistant", blocks: AnthropicBlock[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };

  for (const message of messages) {
    switch (message.role) {
      case "system":
        system.push(message.content);
        break;
      case "user":
        if (cache && message.cachePrefixChars && message.cachePrefixChars > 0 && message.cachePrefixChars < message.content.length) {
          append("user", [
            { type: "text", text: message.content.slice(0, message.cachePrefixChars), cache_control: { type: "ephemeral" } },
            { type: "text", text: message.content.slice(message.cachePrefixChars) },
          ]);
          cache = false;
        } else {
          append("user", message.content === "" ? [] : [{ type: "text", text: message.content }]);
        }
        break;
      case "tool":
        append("user", [
          {
            type: "tool_result",
            tool_use_id: message.toolCallId,
            content: message.content,
            ...(message.isError ? { is_error: true } : {}),
          },
        ]);
        break;
      case "assistant": {
        const blocks: AnthropicBlock[] = [];
        if (message.reasoning && message.reasoningSignature) {
          blocks.push({ type: "thinking", thinking: message.reasoning, signature: message.reasoningSignature });
        }
        if (message.content !== "") blocks.push({ type: "text", text: message.content });
        for (const call of message.toolCalls ?? []) {
          blocks.push({ type: "tool_use", id: call.id, name: call.name, input: parseArgumentsObject(call.arguments) });
        }
        append("assistant", blocks);
        break;
      }
    }
  }
  return { system: system.join("\n\n"), messages: out };
}

function anthropicEffort(level: ReasoningLevel | undefined, levels: readonly ReasoningLevel[]): ReasoningLevel {
  const supported = levels.filter((l) => ANTHROPIC_EFFORTS.includes(l));
  const wanted = level === undefined || level === "none" || level === "minimal" ? "low" : level;
  return resolveReasoningLevel(supported.length > 0 ? supported : ANTHROPIC_EFFORTS, "thinking", wanted) ?? "high";
}

function sharedPrefix(request: LlmRequest): string | null {
  for (const m of request.messages) {
    if (m.role === "user" && m.cachePrefixChars && m.cachePrefixChars > 0 && m.cachePrefixChars < m.content.length) {
      return m.content.slice(0, m.cachePrefixChars);
    }
  }
  return null;
}

/** Only the direct API accepts our explicit cache breakpoints. */
function cachePrefix(endpoint: LlmEndpointConfig, request: LlmRequest): string | null {
  if (endpoint.provider !== "anthropic" || effectiveProtocol(endpoint) !== "anthropic-messages" ||
      resolveBaseUrl(endpoint) !== getPreset("anthropic").baseUrl || request.extraBody?.cache_control !== undefined) return null;
  return sharedPrefix(request);
}

/** Shorter shared prefixes are not worth holding a call back for (about 4 000 tokens). */
export const AUTOMATIC_CACHE_MIN_CHARS = 16_000;
/** Longest wait for the first call on a prefix, by when the provider's cache can serve it. */
const PREFIX_WAIT_MS = { explicit: 3_000, automatic: 6_000 } as const;

/**
 * Calls with the same prefix (`cachePrefixChars`) that start together all miss the provider's prefix cache, so the
 * first one goes ahead and its peers follow once the cache can serve them, the first call fails, or a bounded wait
 * ends. Scoped to a part and endpoint.
 *
 * - `explicit` breakpoints (native Anthropic) are readable from the first stream event.
 * - `automatic` prefix caches (`ModelProfile.automaticPrefixCache`, DeepSeek) are written as the call ends. Measured on
 *   production parts: 22% of the prompt was served from cache for peers started together, 96% for those started after
 *   the first call had ended.
 */
export function coordinatePrefixes() {
  const warming = new Map<string, Promise<void>>();
  return async (options: LlmClientOptions, request: LlmRequest, send: (o: LlmClientOptions, r: LlmRequest) => Promise<LlmResult>) => {
    let prefix = cachePrefix(options.endpoint, request);
    const kind = prefix ? "explicit" : "automatic";
    if (!prefix && resolveModelProfile(options.endpoint, request.model).automaticPrefixCache) {
      prefix = sharedPrefix(request);
      if (prefix && prefix.length < AUTOMATIC_CACHE_MIN_CHARS) prefix = null;
    }
    if (!prefix) return send(options, request);
    const key = request.model + "\n" + prefix;
    const ready = warming.get(key);
    if (ready) {
      const started = Date.now();
      const limit = Math.min(PREFIX_WAIT_MS[kind], (request.deadlineMs ?? 15_000) / 5);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([ready, new Promise<void>(resolve => { timer = setTimeout(resolve, limit); })]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      const remaining = request.deadlineMs === undefined ? undefined : request.deadlineMs - (Date.now() - started);
      if (remaining !== undefined && remaining <= 0) throw new LlmError("timeout", "Prompt cache wait exceeded deadline");
      return send(options, remaining === undefined ? request : { ...request, deadlineMs: remaining });
    }
    let release!: () => void;
    warming.set(key, new Promise<void>(resolve => { release = resolve; }));
    try {
      // The entry stays once the prefix is warm: later turns of these passes must not hold each other back again.
      return await send(kind === "automatic" ? options : { ...options, onFirstEvent: () => { release(); options.onFirstEvent?.(); } }, request);
    } catch (error) {
      warming.delete(key);
      throw error;
    } finally {
      release();
    }
  };
}

function buildAnthropicBody(
  endpoint: LlmEndpointConfig,
  request: LlmRequest,
  profile: ResolvedModelProfile,
): { body: Record<string, unknown>; reasoningEffort?: ReasoningLevel } {
  const preset = getPreset(endpoint.provider);
  const thinking = profile.anthropicThinking ?? { disable: "disabled", enable: "adaptive" };
  // Only the direct Messages API gets explicit breakpoints. Compatible proxies can reject content blocks.
  const cache = cachePrefix(endpoint, request) !== null;
  const { system, messages } = toAnthropicMessages(request.messages, cache);
  const body: Record<string, unknown> = { ...(request.extraBody ?? {}) };
  body.model = request.model;
  let maxTokens = request.maxOutputTokens ?? preset.defaultMaxOutputTokens;
  body.messages = messages;
  body.stream = true;
  if (system) body.system = cache ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] : system;
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      input_schema: tool.parameters,
    }));
  }
  const choice = request.toolChoice;
  if (choice !== undefined || request.parallelToolCalls === false) {
    const toolChoice: Record<string, unknown> =
      choice === undefined || choice === "auto"
        ? { type: "auto" }
        : choice === "none"
          ? { type: "none" }
          : choice === "required"
            ? { type: "any" }
            : { type: "tool", name: choice.name };
    if (request.parallelToolCalls === false && toolChoice.type !== "none") toolChoice.disable_parallel_tool_use = true;
    body.tool_choice = toolChoice;
  }

  // Reasoning controls are applied last so `extraBody` can never re-enable thinking on a mechanical call.
  delete body.thinking;
  const outputConfig: Record<string, unknown> = { ...((body.output_config as Record<string, unknown> | undefined) ?? {}) };
  delete outputConfig.effort;
  let reasoningEffort: ReasoningLevel | undefined;

  if (request.reasoningMode === "none") {
    reasoningEffort = "none";
    if (thinking.disable === "disabled") body.thinking = { type: "disabled" };
    else if (thinking.disable === "between_tools") body.thinking = { type: "between_tools" };
    else {
      // Thinking cannot be switched off on this model: ask for the least the API allows.
      outputConfig.effort = "low";
      reasoningEffort = "low";
    }
  } else if (thinking.enable === "adaptive") {
    const effort = anthropicEffort(request.reasoningEffort ?? "high", profile.reasoningLevels);
    body.thinking = { type: "adaptive", display: "summarized" };
    outputConfig.effort = effort;
    reasoningEffort = effort;
  } else {
    const level = request.reasoningEffort && request.reasoningEffort !== "none" ? request.reasoningEffort : "high";
    const budget = BUDGET_BY_LEVEL[level] ?? 16_384;
    if (maxTokens <= budget) maxTokens = budget + 4096;
    body.thinking = { type: "enabled", budget_tokens: budget };
    reasoningEffort = level;
  }

  body.max_tokens = maxTokens;
  if (Object.keys(outputConfig).length > 0) body.output_config = outputConfig;
  else delete body.output_config;
  return { body, reasoningEffort };
}

/** Builds the HTTP request for a call without sending it (also used to persist traces). */
export function buildLlmHttpRequest(endpoint: LlmEndpointConfig, request: LlmRequest): LlmHttpRequest {
  const preset = getPreset(endpoint.provider);
  const protocol = effectiveProtocol(endpoint);
  const baseUrl = resolveBaseUrl(endpoint);
  const model = endpointModel(endpoint.provider, request.model);
  if (model !== request.model) request = { ...request, model };
  const profile = resolveModelProfile(endpoint, model);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "text/event-stream",
    ...preset.defaultHeaders,
  };
  if (protocol === "anthropic-messages") {
    headers["anthropic-version"] ??= "2023-06-01";
    if (endpoint.apiKey) headers["x-api-key"] = endpoint.apiKey;
  } else if (endpoint.apiKey) {
    headers.authorization = `Bearer ${endpoint.apiKey}`;
  }
  if (endpoint.gatewayToken) headers["cf-aig-authorization"] = `Bearer ${endpoint.gatewayToken}`;
  Object.assign(headers, endpoint.headers ?? {});

  const built =
    protocol === "anthropic-messages"
      ? buildAnthropicBody(endpoint, request, profile)
      : buildOpenAiBody(endpoint, request, profile);
  const url = `${baseUrl}${protocol === "anthropic-messages" ? "/messages" : "/chat/completions"}`;
  const out: LlmHttpRequest = { url, headers, body: built.body, protocol };
  if (built.reasoningEffort !== undefined) out.reasoningEffort = built.reasoningEffort;
  return out;
}

const SECRET_HEADERS = new Set(["authorization", "x-api-key", "cf-aig-authorization", "api-key"]);

/** Copy of request headers safe to log or persist. */
export function redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = SECRET_HEADERS.has(key.toLowerCase()) ? "[redacted]" : value;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Transport: one attempt
// ---------------------------------------------------------------------------------------------------------------

/** Thrown inside an attempt that lost the hedge race; never surfaces to callers. */
class HedgeLostError extends Error {
  override name = "HedgeLostError";
}

interface AttemptContext {
  fetch: FetchLike;
  http: LlmHttpRequest;
  now: () => number;
  /** Claims the win on this attempt's first SSE event; false when the sibling already won. */
  claim: () => boolean;
  onDelta: ((delta: LlmStreamDelta) => void) | undefined;
  idleTimeoutMs: number | undefined;
  firstEventTimeoutMs: number | undefined;
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/**
 * A completion that produced no answer and no tool call while spending the whole output cap was cut off by the cap,
 * whatever the provider reported. DeepSeek through OpenAI-compatible gateways reports `finish_reason: null` (read as
 * "stop") when the cap is reached mid-reasoning; callers must see `length`, not an empty answer.
 */
export function withCapDetected(completion: LlmCompletion, body: Readonly<Record<string, unknown>>): LlmCompletion {
  if (completion.finishReason === "length" || completion.toolCalls.length > 0 || completion.text.trim() !== "") return completion;
  const raw = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
  const cap = typeof raw === "number" ? raw : undefined;
  if (cap === undefined || completion.usage.outputTokens < cap) return completion;
  return { ...completion, finishReason: "length" };
}

async function runAttempt(ctx: AttemptContext, signal: AbortSignal): Promise<LlmCompletion> {
  const response = await ctx.fetch(ctx.http.url, {
    method: "POST",
    headers: ctx.http.headers,
    body: JSON.stringify(ctx.http.body),
    signal,
  });
  if (!response.ok) {
    throw classifyHttpError(response.status, await readErrorBody(response), response.headers, ctx.now());
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const text = await readErrorBody(response);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch (cause) {
      throw parseError("LLM endpoint returned malformed JSON instead of an event stream", cause);
    }
    if (typeof payload === "object" && payload !== null && "error" in payload) throw classifyStreamError(payload, ctx.now());
    throw parseError("LLM endpoint returned JSON instead of an event stream (is streaming supported?)");
  }
  if (!response.body) throw parseError("LLM endpoint returned an empty body");

  const accumulator: StreamAccumulator =
    ctx.http.protocol === "anthropic-messages" ? new AnthropicStreamAccumulator() : new OpenAiStreamAccumulator();
  const reader = response.body.getReader();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleError: LlmError | undefined;
  const clearIdle = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  let sawEvent = false;
  const armIdle = () => {
    clearIdle();
    const limit = sawEvent ? ctx.idleTimeoutMs : (ctx.firstEventTimeoutMs ?? ctx.idleTimeoutMs);
    if (limit === undefined || limit <= 0) return;
    const ms = limit;
    idleTimer = setTimeout(() => {
      idleError = timeoutError(ms);
      reader.cancel(idleError).catch(() => undefined);
    }, ms);
  };
  const onAbort = () => {
    clearIdle();
    reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const decoder = new TextDecoder();
  const parser = new SseParser();
  let claimed = false;
  const claimOnce = () => {
    if (claimed) return;
    if (!ctx.claim()) throw new HedgeLostError("sibling stream won");
    claimed = true;
    accumulator.onDelta = ctx.onDelta;
  };
  const feed = (events: ReturnType<SseParser["push"]>): boolean => {
    for (const event of events) {
      sawEvent = true;
      claimOnce();
      if (accumulator.push(event)) return true;
    }
    return false;
  };

  try {
    if (signal.aborted) throw signal.reason;
    let ended = false;
    armIdle();
    for (;;) {
      const { done, value } = await reader.read();
      if (idleError) throw idleError;
      if (signal.aborted) throw signal.reason;
      if (done) break;
      if (feed(parser.push(decoder.decode(value, { stream: true })))) {
        ended = true;
        break;
      }
      armIdle();
    }
    clearIdle();
    if (!ended) feed([...parser.push(decoder.decode()), ...parser.flush()]);
    else reader.cancel().catch(() => undefined);
    claimOnce(); // a stream that ended without any event still has to win to count
    return withCapDetected(accumulator.finish(), ctx.http.body);
  } catch (error) {
    reader.cancel(error).catch(() => undefined);
    throw idleError ?? error;
  } finally {
    clearIdle();
    signal.removeEventListener("abort", onAbort);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Orchestration: deadline + hedging
// ---------------------------------------------------------------------------------------------------------------

function toLlmError(error: unknown): LlmError {
  if (isLlmError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new LlmError("transient", `LLM request failed: ${message}`, { cause: error });
}

/** Rough size of a token in the code and English a review sends and receives. */
const CHARS_PER_TOKEN = 4;

/** What a stream that never reached its usage report used, estimated from its text. Cache hits are unknown: none counted. */
function partialUsage(body: Readonly<Record<string, unknown>>, streamed: { reasoning: number; answer: number }): TokenUsage {
  const tokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);
  const prompt = [body.system, body.tools, body.messages].reduce<number>((n, part) => n + (part === undefined ? 0 : JSON.stringify(part).length), 0);
  const reasoningTokens = tokens(streamed.reasoning);
  return { inputTokens: tokens(prompt), cachedInputTokens: 0, outputTokens: reasoningTokens + tokens(streamed.answer), reasoningTokens };
}

/** Streams one completion. See `LlmRequest` for hedging, deadline and reasoning controls. */
export async function streamLlm(options: LlmClientOptions, request: LlmRequest): Promise<LlmResult> {
  const now = options.now ?? (() => Date.now());
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const http = buildLlmHttpRequest(options.endpoint, request);
  const callerSignal = request.signal;
  if (callerSignal?.aborted) throw callerSignal.reason;

  const startedAt = now();
  const master = new AbortController();
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  const streamed = { reasoning: 0, answer: 0 };
  const onDelta = (delta: LlmStreamDelta) => {
    if (delta.type === "reasoning") streamed.reasoning += delta.text.length;
    else streamed.answer += delta.type === "text" ? delta.text.length : delta.argumentsDelta.length;
    request.onDelta?.(delta);
  };
  const detach: (() => void)[] = [];

  return new Promise<LlmResult>((resolve, reject) => {
    interface Attempt {
      controller: AbortController;
      settled: boolean;
      error?: unknown;
    }
    const attempts: Attempt[] = [];
    let winner = -1;
    let firstEventAt = 0;
    let finished = false;

    const finish = (settle: () => void) => {
      if (finished) return;
      finished = true;
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      if (hedgeTimer !== undefined) clearTimeout(hedgeTimer);
      for (const off of detach) off();
      attempts.forEach((attempt, i) => {
        if (i !== winner) attempt.controller.abort(new HedgeLostError("call finished"));
      });
      settle();
    };

    const fail = (error: unknown) => {
      finish(() => {
        if (callerSignal?.aborted && !isLlmError(error)) return reject(callerSignal.reason);
        const typed = toLlmError(error);
        if (winner !== -1) typed.usage ??= partialUsage(http.body, streamed);
        reject(typed);
      });
      if (!master.signal.aborted) master.abort(new HedgeLostError("call failed"));
    };

    // Hard deadline and caller cancellation both abort everything in flight, immediately.
    master.signal.addEventListener(
      "abort",
      () => {
        if (!finished) fail(master.signal.reason);
      },
      { once: true },
    );
    if (request.deadlineMs !== undefined) {
      const deadlineMs = request.deadlineMs;
      deadlineTimer = setTimeout(() => master.abort(timeoutError(deadlineMs)), deadlineMs);
    }
    if (callerSignal) {
      const onCallerAbort = () => master.abort(callerSignal.reason);
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      detach.push(() => callerSignal.removeEventListener("abort", onCallerAbort));
    }

    const claim = (index: number): boolean => {
      if (winner === -1) {
        winner = index;
        firstEventAt = now();
        options.onFirstEvent?.();
        if (hedgeTimer !== undefined) clearTimeout(hedgeTimer); // a stream is flowing: no hedge needed
        attempts.forEach((attempt, i) => {
          if (i !== index) attempt.controller.abort(new HedgeLostError("sibling stream won"));
        });
        return true;
      }
      return winner === index;
    };

    const launch = () => {
      const index = attempts.length;
      const controller = new AbortController();
      const attempt: Attempt = { controller, settled: false };
      attempts.push(attempt);
      const relay = () => controller.abort(master.signal.reason);
      master.signal.addEventListener("abort", relay, { once: true });

      runAttempt(
        {
          fetch: fetchImpl,
          http,
          now,
          claim: () => claim(index),
          onDelta,
          idleTimeoutMs: request.idleTimeoutMs,
          firstEventTimeoutMs: request.firstEventTimeoutMs,
        },
        controller.signal,
      ).then(
        (completion) => {
          attempt.settled = true;
          master.signal.removeEventListener("abort", relay);
          if (!claim(index)) return;
          const end = now();
          const result: LlmResult = {
            ...completion,
            ...(options.endpoint.provider === "routerplus" ? { model: endpointModel(options.endpoint.provider, request.model) } : {}),
            hedged: attempts.length > 1,
            winner: index === 0 ? "primary" : "hedge",
            attempts: attempts.length,
            latencyMs: end - startedAt,
            firstEventMs: firstEventAt - startedAt,
            provider: options.endpoint.provider,
            protocol: http.protocol,
          };
          if (http.reasoningEffort !== undefined) result.reasoningEffort = http.reasoningEffort;
          finish(() => resolve(result));
        },
        (error: unknown) => {
          attempt.settled = true;
          attempt.error = error;
          master.signal.removeEventListener("abort", relay);
          if (finished || error instanceof HedgeLostError) return;
          if (winner === index) return fail(error);
          if (winner !== -1) return; // the loser failing after being aborted
          if (attempts.some((a) => !a.settled)) return; // the sibling may still deliver
          // Every attempt failed before emitting: report the primary's failure unless it was only an abort.
          const primary = attempts[0]?.error;
          fail(primary instanceof HedgeLostError || primary === undefined ? error : primary);
        },
      );
    };

    launch();
    if (request.hedgeAfterMs !== undefined && request.hedgeAfterMs >= 0 && !finished) {
      hedgeTimer = setTimeout(() => {
        const pending = () => !finished && winner === -1 && attempts.length === 1 && !attempts[0]?.settled;
        if (!pending()) return;
        if (!options.tryHedge) launch();
        else void options.tryHedge().then(ok => { if (ok && pending()) launch(); }, () => undefined);
      }, request.hedgeAfterMs);
    }
  });
}
