/**
 * Server-Sent Events parsing plus protocol accumulators that turn OpenAI Chat Completions and Anthropic Messages
 * streams into one `LlmCompletion`.
 */
import { classifyStreamError, LlmError, parseError } from "./errors.ts";
import { onlyQuotedMarkup, recoverTextToolCalls, removeTextToolCalls, streamableLength, stripToolMarkup } from "./textToolCalls.ts";
import type { LlmCompletion, LlmFinishReason, LlmStreamDelta, LlmToolCall, TokenUsage } from "./types.ts";

export interface SseEvent {
  /** Event name (`"message"` when the stream gave none). */
  event: string;
  data: string;
  id?: string;
}

/**
 * Incremental SSE parser (WHATWG event-stream rules): handles `\n`, `\r\n` and `\r` line endings split across
 * chunks, multi-line `data:` fields, comments and keep-alives.
 */
export class SseParser {
  private buffer = "";
  private dataLines: string[] = [];
  private eventName = "";
  private lastId: string | undefined;

  push(chunk: string): SseEvent[] {
    const out: SseEvent[] = [];
    const buf = this.buffer + chunk;
    let start = 0;
    for (let i = 0; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      // A trailing CR may be the first half of CRLF; wait for the next chunk to decide.
      if (c === 13 && i + 1 >= buf.length) break;
      this.processLine(buf.slice(start, i), out);
      if (c === 13 && buf.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
    }
    this.buffer = buf.slice(start);
    return out;
  }

  /** Ends the stream: processes a final unterminated line and dispatches any pending event. */
  flush(): SseEvent[] {
    const out: SseEvent[] = [];
    if (this.buffer.length > 0) {
      this.processLine(this.buffer.replace(/\r$/, ""), out);
      this.buffer = "";
    }
    this.dispatch(out);
    return out;
  }

  private processLine(line: string, out: SseEvent[]): void {
    if (line === "") {
      this.dispatch(out);
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
    else if (field === "event") this.eventName = value;
    else if (field === "id" && !value.includes("\0")) this.lastId = value;
  }

  private dispatch(out: SseEvent[]): void {
    if (this.dataLines.length > 0) {
      const event: SseEvent = { event: this.eventName || "message", data: this.dataLines.join("\n") };
      if (this.lastId !== undefined) event.id = this.lastId;
      out.push(event);
    }
    this.dataLines = [];
    this.eventName = "";
  }
}

/** Assembles one protocol's stream into a completion. */
export interface StreamAccumulator {
  /** Receives deltas once this stream has won the hedge race. */
  onDelta: ((delta: LlmStreamDelta) => void) | undefined;
  /** Feeds one SSE event; returns `true` once the stream has signalled its end. */
  push(event: SseEvent): boolean;
  /** Returns the assembled completion, or throws when the stream ended before completing. */
  finish(): LlmCompletion;
}

type Json = Record<string, unknown>;

function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseEventJson(event: SseEvent): Json {
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.data);
  } catch (cause) {
    throw parseError(`Malformed JSON in LLM stream event: ${event.data.slice(0, 200)}`, cause);
  }
  const json = record(parsed);
  if (!json) throw parseError(`Unexpected LLM stream payload: ${event.data.slice(0, 200)}`);
  return json;
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
}

/** Normalizes OpenAI-style usage (`prompt_tokens`, `*_details`, DeepSeek `prompt_cache_hit_tokens`). */
export function normalizeOpenAiUsage(raw: unknown): TokenUsage {
  const u = record(raw);
  if (!u) return emptyUsage();
  const promptDetails = record(u.prompt_tokens_details) ?? record(u.input_tokens_details);
  const completionDetails = record(u.completion_tokens_details) ?? record(u.output_tokens_details);
  return {
    inputTokens: num(u.prompt_tokens) ?? num(u.input_tokens) ?? 0,
    cachedInputTokens: num(promptDetails?.cached_tokens) ?? num(u.prompt_cache_hit_tokens) ?? 0,
    outputTokens: num(u.completion_tokens) ?? num(u.output_tokens) ?? 0,
    reasoningTokens: num(completionDetails?.reasoning_tokens) ?? 0,
  };
}

/**
 * Normalizes Anthropic usage. Anthropic's `input_tokens` excludes cache reads and writes, so they are added back to
 * make `inputTokens` the full prompt size. Thinking tokens are part of `output_tokens`; they are only broken out
 * when the API reports them.
 */
export function normalizeAnthropicUsage(raw: unknown): TokenUsage {
  const u = record(raw);
  if (!u) return emptyUsage();
  const cacheRead = num(u.cache_read_input_tokens) ?? 0;
  const cacheWrite = num(u.cache_creation_input_tokens) ?? 0;
  // Writes are already in inputTokens. Add only the premium (5 min: 1.25x, 1 hour: 2x).
  const oneHour = Math.min(cacheWrite, num(record(u.cache_creation)?.ephemeral_1h_input_tokens) ?? 0);
  const outputDetails = record(u.output_tokens_details);
  return {
    inputTokens: (num(u.input_tokens) ?? 0) + cacheRead + cacheWrite,
    cachedInputTokens: cacheRead,
    ...(cacheWrite > 0 ? { cacheWritePremiumTokens: (cacheWrite - oneHour) * 0.25 + oneHour } : {}),
    outputTokens: num(u.output_tokens) ?? 0,
    reasoningTokens:
      num(outputDetails?.thinking_tokens) ?? num(outputDetails?.reasoning_tokens) ?? num(u.thinking_tokens) ?? 0,
  };
}

function mapOpenAiFinish(reason: string): LlmFinishReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "unknown";
  }
}

function mapAnthropicStop(reason: string): LlmFinishReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
    case "pause_turn":
      return "stop";
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "refusal":
      return "refusal";
    default:
      return "unknown";
  }
}

function incomplete(protocol: string): LlmError {
  return new LlmError("transient", `${protocol} stream ended before completion`, { code: "stream_incomplete" });
}

interface ToolSlot {
  index: number;
  id: string;
  name: string;
  args: string;
}

function finalizeToolCalls(slots: Iterable<ToolSlot>): LlmToolCall[] {
  return [...slots]
    .sort((a, b) => a.index - b.index)
    .map((slot) => ({
      id: slot.id || `call_${slot.index}`,
      name: slot.name,
      arguments: slot.args.trim() === "" ? "{}" : slot.args,
    }));
}

/** OpenAI Chat Completions streaming (`chat.completion.chunk`), as spoken by OpenAI-compatible providers. */
export class OpenAiStreamAccumulator implements StreamAccumulator {
  onDelta: ((delta: LlmStreamDelta) => void) | undefined;
  private text = "";
  /** Text already forwarded to `onDelta`; DSML markup and a possible partial opener are held back. */
  private streamed = 0;
  private holding = false;
  private reasoning = "";
  private readonly tools = new Map<number, ToolSlot>();
  private lastToolIndex = -1;
  private usage: TokenUsage | undefined;
  private rawFinish: string | undefined;
  private model: string | undefined;
  private responseId: string | undefined;
  private done = false;

  push(event: SseEvent): boolean {
    const data = event.data.trim();
    if (data === "[DONE]") {
      this.done = true;
      return true;
    }
    if (data === "") return false;
    const json = parseEventJson(event);
    if (json.error !== undefined) throw classifyStreamError(json);

    this.model ??= str(json.model);
    this.responseId ??= str(json.id);
    if (json.usage !== undefined && json.usage !== null) this.usage = normalizeOpenAiUsage(json.usage);

    const choices = Array.isArray(json.choices) ? json.choices : [];
    for (const rawChoice of choices) {
      const choice = record(rawChoice);
      if (!choice || (num(choice.index) ?? 0) !== 0) continue;
      const delta = record(choice.delta) ?? record(choice.message);
      if (delta) this.applyDelta(delta);
      const finish = str(choice.finish_reason);
      if (finish) this.rawFinish = finish;
    }
    return false;
  }

  private applyDelta(delta: Json): void {
    const content = str(delta.content);
    if (content) {
      this.text += content;
      this.streamText(false);
    }
    const reasoning = str(delta.reasoning_content) ?? str(delta.reasoning);
    if (reasoning) {
      this.reasoning += reasoning;
      this.onDelta?.({ type: "reasoning", text: reasoning });
    }
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const rawFragment of toolCalls) {
      const fragment = record(rawFragment);
      if (fragment) this.applyToolFragment(fragment);
    }
  }

  private applyToolFragment(fragment: Json): void {
    const id = str(fragment.id);
    let index = num(fragment.index);
    if (index === undefined) {
      // Providers that omit `index`: a new id starts a new call, anything else continues the last one.
      const known = id === undefined ? undefined : [...this.tools.values()].find((slot) => slot.id === id);
      index = known?.index ?? (id !== undefined || this.lastToolIndex < 0 ? this.lastToolIndex + 1 : this.lastToolIndex);
    }
    this.lastToolIndex = Math.max(this.lastToolIndex, index);

    let slot = this.tools.get(index);
    if (!slot) {
      slot = { index, id: "", name: "", args: "" };
      this.tools.set(index, slot);
    }
    if (id && !slot.id) slot.id = id;
    const fn = record(fragment.function);
    const name = str(fn?.name);
    if (name && !slot.name) slot.name = name;
    const rawArgs = fn?.arguments;
    const args = typeof rawArgs === "string" ? rawArgs : rawArgs === undefined || rawArgs === null ? "" : JSON.stringify(rawArgs);
    slot.args += args;

    if (this.onDelta && (args || id || name)) {
      const delta: LlmStreamDelta = { type: "tool_call", index, argumentsDelta: args };
      if (id) delta.id = id;
      if (name) delta.name = name;
      this.onDelta(delta);
    }
  }

  /** Forwards new text, but never DSML tool-call markup (recovered into tool calls by `finish`). */
  private streamText(final: boolean): void {
    if (this.holding) return;
    // Everything before `streamed` was already cleared, so only the unsent tail can hold markup.
    const safe = streamableLength(this.text.slice(this.streamed));
    this.holding = safe.markup;
    const end = final && !safe.markup ? this.text.length : this.streamed + safe.length;
    if (end > this.streamed) {
      this.onDelta?.({ type: "text", text: this.text.slice(this.streamed, end) });
      this.streamed = end;
    }
  }

  /**
   * Once the markup's fate is known, streams the text after it. What was streamed ends at or before the first tag, so
   * it is also the start of the text without calls; live text then differs from the final text only by whitespace.
   */
  private streamRecoveredTail(): void {
    if (!this.holding) return;
    const tail = removeTextToolCalls(this.text).slice(this.streamed).trimEnd();
    if (tail.trim() !== "") this.onDelta?.({ type: "text", text: tail });
    this.streamed = this.text.length;
  }

  finish(): LlmCompletion {
    if (!this.done && this.rawFinish === undefined) throw incomplete("OpenAI-compatible");
    this.streamText(true);
    let toolCalls = finalizeToolCalls(this.tools.values());
    let text = this.text;
    // Some DeepSeek-compatible gateways stream the model's native tool-call markup as content.
    const recovered = toolCalls.length === 0 ? recoverTextToolCalls(text) : null;
    if (recovered) {
      ({ toolCalls, text } = recovered);
      this.streamRecoveredTail();
    } else if (toolCalls.length === 0 && stripToolMarkup(text).trim() === "") {
      // A thinking model sometimes writes its call inside the reasoning and ends the turn with no answer at all.
      const fromReasoning = recoverTextToolCalls(this.reasoning);
      if (fromReasoning) toolCalls = fromReasoning.toolCalls.map((call, i) => ({ ...call, id: `reasoning_${i}` }));
    } else if (onlyQuotedMarkup(text)) {
      this.streamRecoveredTail();
    }
    let finishReason = mapOpenAiFinish(this.rawFinish ?? "stop");
    // Several compatible providers report "stop" even when the turn ends in tool calls.
    if (finishReason === "stop" && toolCalls.length > 0) finishReason = "tool_calls";
    const completion: LlmCompletion = {
      text,
      reasoning: this.reasoning,
      toolCalls,
      usage: this.usage ?? emptyUsage(),
      finishReason,
    };
    if (this.rawFinish !== undefined) completion.rawFinishReason = this.rawFinish;
    if (this.model !== undefined) completion.model = this.model;
    if (this.responseId !== undefined) completion.responseId = this.responseId;
    return completion;
  }
}

interface AnthropicBlock {
  type: string;
  toolIndex?: number;
  id?: string;
  name?: string;
  json: string;
  initialInput?: unknown;
}

/** Anthropic Messages streaming (`message_start` … `message_stop`). */
export class AnthropicStreamAccumulator implements StreamAccumulator {
  onDelta: ((delta: LlmStreamDelta) => void) | undefined;
  private text = "";
  private reasoning = "";
  private signature: string | undefined;
  private readonly blocks = new Map<number, AnthropicBlock>();
  private toolCount = 0;
  private rawUsage: Json = {};
  private rawStop: string | undefined;
  private model: string | undefined;
  private responseId: string | undefined;
  private done = false;

  push(event: SseEvent): boolean {
    if (event.data.trim() === "") return false;
    const json = parseEventJson(event);
    const type = str(json.type) ?? event.event;
    switch (type) {
      case "message_start": {
        const message = record(json.message);
        this.model = str(message?.model);
        this.responseId = str(message?.id);
        this.mergeUsage(message?.usage);
        return false;
      }
      case "content_block_start": {
        const index = num(json.index) ?? this.blocks.size;
        const block = record(json.content_block) ?? {};
        const blockType = str(block.type) ?? "unknown";
        const entry: AnthropicBlock = { type: blockType, json: "" };
        if (blockType === "tool_use" || blockType === "server_tool_use") {
          entry.toolIndex = this.toolCount++;
          const id = str(block.id);
          const name = str(block.name);
          if (id !== undefined) entry.id = id;
          if (name !== undefined) entry.name = name;
          entry.initialInput = block.input;
          if (this.onDelta) {
            const delta: LlmStreamDelta = { type: "tool_call", index: entry.toolIndex, argumentsDelta: "" };
            if (id !== undefined) delta.id = id;
            if (name !== undefined) delta.name = name;
            this.onDelta(delta);
          }
        } else if (blockType === "text") {
          this.appendText(str(block.text) ?? "");
        } else if (blockType === "thinking") {
          // A signature belongs to one thinking block; keep the latest block's.
          this.signature = str(block.signature) || undefined;
          this.appendReasoning(str(block.thinking) ?? "");
        }
        this.blocks.set(index, entry);
        return false;
      }
      case "content_block_delta": {
        const block = this.blocks.get(num(json.index) ?? -1);
        const delta = record(json.delta) ?? {};
        switch (str(delta.type)) {
          case "text_delta":
            this.appendText(str(delta.text) ?? "");
            break;
          case "thinking_delta":
            this.appendReasoning(str(delta.thinking) ?? "");
            break;
          case "signature_delta":
            this.signature = (this.signature ?? "") + (str(delta.signature) ?? "");
            break;
          case "input_json_delta": {
            const partial = str(delta.partial_json) ?? "";
            if (block) {
              block.json += partial;
              if (block.toolIndex !== undefined && partial) {
                this.onDelta?.({ type: "tool_call", index: block.toolIndex, argumentsDelta: partial });
              }
            }
            break;
          }
          default:
            break;
        }
        return false;
      }
      case "message_delta": {
        const stop = str(record(json.delta)?.stop_reason);
        if (stop) this.rawStop = stop;
        this.mergeUsage(json.usage);
        return false;
      }
      case "message_stop":
        this.done = true;
        return true;
      case "error":
        throw classifyStreamError(json);
      default:
        return false; // ping, content_block_stop, and future event types
    }
  }

  private appendText(text: string): void {
    if (!text) return;
    this.text += text;
    this.onDelta?.({ type: "text", text });
  }

  private appendReasoning(text: string): void {
    if (!text) return;
    this.reasoning += text;
    this.onDelta?.({ type: "reasoning", text });
  }

  private mergeUsage(raw: unknown): void {
    const usage = record(raw);
    if (!usage) return;
    for (const [key, value] of Object.entries(usage)) {
      if (value !== null && value !== undefined) this.rawUsage[key] = value;
    }
  }

  finish(): LlmCompletion {
    if (!this.done) throw incomplete("Anthropic");
    const slots: ToolSlot[] = [];
    for (const block of this.blocks.values()) {
      if (block.type !== "tool_use" || block.toolIndex === undefined) continue;
      const initial = record(block.initialInput);
      const args =
        block.json.trim() !== "" ? block.json : initial && Object.keys(initial).length > 0 ? JSON.stringify(initial) : "";
      slots.push({ index: block.toolIndex, id: block.id ?? "", name: block.name ?? "", args });
    }
    const toolCalls = finalizeToolCalls(slots);
    const completion: LlmCompletion = {
      text: this.text,
      reasoning: this.reasoning,
      toolCalls,
      usage: normalizeAnthropicUsage(this.rawUsage),
      finishReason: mapAnthropicStop(this.rawStop ?? "end_turn"),
    };
    if (this.signature !== undefined) completion.reasoningSignature = this.signature;
    if (this.rawStop !== undefined) completion.rawFinishReason = this.rawStop;
    if (this.model !== undefined) completion.model = this.model;
    if (this.responseId !== undefined) completion.responseId = this.responseId;
    return completion;
  }
}
