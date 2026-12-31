import { AUTOMATIC_CACHE_MIN_CHARS, coordinatePrefixes, type LlmResult } from "../src/llm/client.ts";
import { describe, expect, it } from "vitest";
import { estimateCallCost } from "../ember/llm.ts";
import {
  buildLlmHttpRequest,
  classifyHttpError,
  classifyStreamError,
  createLlmClient,
  creditMultiplier,
  hasDsmlMarkup,
  honoredReasoningLevels,
  LlmError,
  modelPricing,
  parseRetryAfterMs,
  parseToolArguments,
  planConcurrency,
  recoverDsmlToolCalls,
  recoverTextToolCalls,
  redactHeaders,
  refusalBackoffMs,
  resolveReasoningLevel,
  SseParser,
  streamableLength,
  streamLlm,
  type FetchLike,
  type LlmEndpointConfig,
  type LlmRequest,
  type LlmStreamDelta,
} from "../src/llm/index.ts";
import {
  effectiveOutputCap,
  openEndedReasoning,
  readStructured,
  repairJson,
  resolveModelProfile,
  runStructured,
  stripToolMarkup,
  toolPayloads,
  type Completion,
  type LlmToolDefinition,
  type ParseResult,
  type ToolPayload,
} from "../src/llm/index.ts";

// -------------------------------------------------------------------------------------------------
// Test doubles: SSE responses with scripted timing, and a recording fetch that honors AbortSignal.
// -------------------------------------------------------------------------------------------------

type Step = string | { delay: number };

interface ScriptedStream {
  response: Response;
  readonly cancelled: () => boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sseStream(steps: Step[], init: { status?: number; headers?: Record<string, string> } = {}): ScriptedStream {
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      void (async () => {
        for (const step of steps) {
          if (cancelled) return;
          if (typeof step === "string") controller.enqueue(encoder.encode(step));
          else await sleep(step.delay);
        }
        if (!cancelled) controller.close();
      })();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, {
      status: init.status ?? 200,
      headers: { "content-type": "text/event-stream", ...(init.headers ?? {}) },
    }),
    cancelled: () => cancelled,
  };
}

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
  signal: AbortSignal;
}

function recordingFetch(handler: (call: RecordedCall, index: number) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call: RecordedCall = {
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
      signal: init.signal as AbortSignal,
    };
    calls.push(call);
    if (call.signal.aborted) throw call.signal.reason;
    return handler(call, calls.length - 1);
  };
  return { fetch, calls };
}

/** A fetch that never answers until its signal aborts. */
function hangUntilAborted(signal: AbortSignal): Promise<Response> {
  return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
}

const data = (payload: unknown) => `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
const event = (name: string, payload: unknown) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`;

const OPENDESIGN: LlmEndpointConfig = { provider: "opendesign", apiKey: "sk-opendesign-secret-key", plan: "pro" };
const ANTHROPIC: LlmEndpointConfig = { provider: "anthropic", apiKey: "sk-ant-secret-key-123" };

const baseRequest = (overrides: Partial<LlmRequest> = {}): LlmRequest => ({
  model: "deepseek-v4.1-flash",
  messages: [
    { role: "system", content: "You review pull requests." },
    { role: "user", content: "Review this diff." },
  ],
  reasoningMode: "thinking",
  ...overrides,
});

it("pins RouterPlus fallback calls to the included model and uses its native review profile", async () => {
  const model = "deepseek/deepseek-v4.1-flash-1214";
  const endpoint = { provider: "routerplus", plan: "pass-plus", apiKey: "test" } as const;
  expect(planConcurrency(endpoint)).toBe(10);
  expect(resolveModelProfile(endpoint, model)).toMatchObject({
    pricing: { inputUsdPerMillion: 0.3, cachedInputUsdPerMillion: 0.006, outputUsdPerMillion: 1.2 },
    creditMultiplier: 1, automaticPrefixCache: true, openEndedThinking: false,
  });
  const transport = recordingFetch(() => sseStream(openAiTextStream("review")).response);
  const result = await streamLlm({ endpoint, fetch: transport.fetch }, baseRequest({
    model: "deepseek-v4.1-flash-eco", reasoningMode: "none", maxOutputTokens: 1024,
  }));
  expect(transport.calls[0]).toMatchObject({
    url: "https://api.routerplus.com/v1/chat/completions", headers: { authorization: "Bearer test" },
    body: { model, stream: true, stream_options: { include_usage: true }, reasoning_effort: "none", max_tokens: 1024 },
  });
  expect(result.model).toBe(model);
  expect(buildLlmHttpRequest(OPENDESIGN, baseRequest({ model })).body.model).toBe("deepseek-v4.1-flash-1214");
  expect(buildLlmHttpRequest(endpoint, baseRequest({ model, maxOutputTokens: 1024 })).body)
    .toMatchObject({ model, reasoning_effort: "high", max_tokens: 4096 });
});

function openAiTextStream(text: string, extra: Step[] = []): Step[] {
  return [
    ...extra,
    data({ id: "c1", model: "m", choices: [{ index: 0, delta: { role: "assistant", content: text } }] }),
    data({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    data("[DONE]"),
  ];
}

// -------------------------------------------------------------------------------------------------

describe("SseParser", () => {
  it("handles CRLF split across chunks, multi-line data, comments and named events", () => {
    const parser = new SseParser();
    const events = [
      ...parser.push(": keep-alive\r"),
      ...parser.push("\nevent: delta\r\ndata: line one\r\ndata: line"),
      ...parser.push(" two\r\n\r"),
      ...parser.push("\ndata:{\"a\":1}\n\n"),
      ...parser.push("data: tail-without-blank-line"),
      ...parser.flush(),
    ];
    expect(events).toEqual([
      { event: "delta", data: "line one\nline two" },
      { event: "message", data: '{"a":1}' },
      { event: "message", data: "tail-without-blank-line" },
    ]);
  });
});

describe("OpenAI-compatible streaming", () => {
  it("assembles text, reasoning, fragmented tool calls and cached/reasoning usage", async () => {
    const chunks: Step[] = [
      data({ id: "chatcmpl-1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { role: "assistant" } }] }),
      data({ choices: [{ index: 0, delta: { reasoning_content: "Check the null " } }] }),
      data({ choices: [{ index: 0, delta: { reasoning_content: "path." } }] }),
      data({ choices: [{ index: 0, delta: { content: "Found " } }] }),
      // One SSE event split mid-JSON across two network chunks, CRLF line endings.
      'data: {"choices":[{"index":0,"delta":{"content":"two issues."}}]}\r',
      "\n\r\n",
      data({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_file", arguments: "" } }],
            },
          },
        ],
      }),
      data({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] } }] }),
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"src/a',
      '.ts\\"}"}}]}}]}\n\n',
      data({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "submit_review", arguments: '{"ok":' } }],
            },
          },
        ],
      }),
      data({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "true}" } }] } }] }),
      data({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      data({
        choices: [],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 300,
          prompt_tokens_details: { cached_tokens: 1000 },
          completion_tokens_details: { reasoning_tokens: 120 },
        },
      }),
      data("[DONE]"),
    ];
    const { fetch, calls } = recordingFetch(() => sseStream(chunks).response);
    const deltas: LlmStreamDelta[] = [];
    const client = createLlmClient({ endpoint: OPENDESIGN, fetch });
    const result = await client.stream(
      baseRequest({
        tools: [
          { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
          { name: "submit_review", parameters: { type: "object" } },
        ],
        toolChoice: "auto",
        onDelta: (d) => deltas.push(d),
      }),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://amr-link.open-design.ai/v1/chat/completions");
    expect(calls[0]!.headers.authorization).toBe("Bearer sk-opendesign-secret-key");
    expect(calls[0]!.body).toMatchObject({
      model: "deepseek-v4.1-flash",
      stream: true,
      stream_options: { include_usage: true },
      tool_choice: "auto",
      reasoning_effort: "high",
    });
    expect(calls[0]!.body.tools[0]).toEqual({
      type: "function",
      function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
    });

    expect(result.text).toBe("Found two issues.");
    expect(result.reasoning).toBe("Check the null path.");
    expect(result.toolCalls).toEqual([
      { id: "call_a", name: "read_file", arguments: '{"path":"src/a.ts"}' },
      { id: "call_b", name: "submit_review", arguments: '{"ok":true}' },
    ]);
    expect(parseToolArguments(result.toolCalls[0]!)).toEqual({ path: "src/a.ts" });
    expect(result.finishReason).toBe("tool_calls");
    expect(result.usage).toEqual({ inputTokens: 1200, cachedInputTokens: 1000, outputTokens: 300, reasoningTokens: 120 });
    expect(result.model).toBe("deepseek-v4.1-flash");
    expect(result.hedged).toBe(false);
    expect(result.attempts).toBe(1);
    expect(result.reasoningEffort).toBe("high");
    expect(deltas.filter((d) => d.type === "text").map((d) => (d as { text: string }).text).join("")).toBe(
      "Found two issues.",
    );
    expect(deltas.some((d) => d.type === "tool_call" && d.name === "submit_review")).toBe(true);
  });

  it("recovers tool calls a gateway streamed as DSML text", async () => {
    const markup = [
      "Looking it up.\n<｜",
      "DSML｜function_calls>\n",
      '<｜DSML｜invoke name="read_file">\n<｜DSML｜parameter name="path" string="true">src/a.ts</｜DSML｜parameter>\n',
      '<｜DSML｜parameter name="startLine" string="false">10</｜DSML｜parameter>\n</｜DSML｜invoke>\n',
      '<｜DSML｜invoke name="search_files">\n<｜DSML｜parameter name="pattern" string="true">a|b</｜DSML｜parameter>\n</｜DSML｜invoke>\n',
      "</｜DSML｜function_calls>",
    ];
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          ...markup.map((content) => data({ choices: [{ index: 0, delta: { content } }] })),
          data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          data("[DONE]"),
        ]).response,
    );
    const deltas: LlmStreamDelta[] = [];
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ onDelta: (d) => deltas.push(d) }));
    // Live listeners get the prose, never the markup (even when its opener is split across chunks).
    expect(deltas.map((d) => (d.type === "text" ? d.text : "")).join("")).toBe("Looking it up.\n");
    expect(result.toolCalls).toEqual([
      { id: "dsml_0", name: "read_file", arguments: '{"path":"src/a.ts","startLine":10}' },
      { id: "dsml_1", name: "search_files", arguments: '{"pattern":"a|b"}' },
    ]);
    expect(result.text).toBe("Looking it up.");
    expect(result.finishReason).toBe("tool_calls");
  });

  it("reads DeepSeek-style prompt_cache_hit_tokens usage", async () => {
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          data({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
          data({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, prompt_cache_hit_tokens: 40 } }),
          data("[DONE]"),
        ]).response,
    );
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ reasoningMode: "none" }));
    expect(result.usage).toEqual({ inputTokens: 50, cachedInputTokens: 40, outputTokens: 5, reasoningTokens: 0 });
  });

  it("fails with a transient error when the stream ends before completing", async () => {
    const { fetch } = recordingFetch(
      () => sseStream([data({ choices: [{ index: 0, delta: { content: "partial" } }] })]).response,
    );
    const error = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).category).toBe("transient");
  });

  it("classifies malformed SSE JSON as parse_error", async () => {
    const { fetch } = recordingFetch(() => sseStream(["data: {not json\n\n"]).response);
    const error = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest()).catch((e: unknown) => e);
    expect((error as LlmError).category).toBe("parse_error");
  });
});

describe("reasoningMode", () => {
  it('sends reasoning_effort "none" on OpenDesign and OpenAI-compatible presets for mechanical calls', async () => {
    for (const endpoint of [
      OPENDESIGN,
      { provider: "openai-compatible", baseUrl: "https://llm.example.com/v1/", apiKey: "k" } as LlmEndpointConfig,
    ]) {
      const { fetch, calls } = recordingFetch(() => sseStream(openAiTextStream("done")).response);
      // extraBody cannot sneak thinking back in.
      const result = await streamLlm(
        { endpoint, fetch },
        baseRequest({ reasoningMode: "none", extraBody: { reasoning_effort: "high", top_p: 0.9 } }),
      );
      expect(calls[0]!.body.reasoning_effort).toBe("none");
      expect(calls[0]!.body.top_p).toBe(0.9);
      expect(result.reasoningEffort).toBe("none");
    }
  });

  it("maps thinking requests onto the levels a model honors", () => {
    expect(honoredReasoningLevels("opendesign", "deepseek-v4.1-flash-eco")).toEqual(["none", "high"]);
    expect(resolveReasoningLevel(["none", "high"], "thinking", "low")).toBe("high");
    expect(resolveReasoningLevel(["none", "low", "medium", "high"], "thinking", "medium")).toBe("medium");
    expect(resolveReasoningLevel(["low", "medium", "high"], "none")).toBe("low");
    expect(resolveReasoningLevel([], "none")).toBeUndefined();
    const gpt4 = buildLlmHttpRequest({ provider: "openai", apiKey: "k" }, baseRequest({ model: "gpt-4.1", reasoningMode: "none" }));
    expect(gpt4.body.reasoning_effort).toBeUndefined();
    const gpt55 = buildLlmHttpRequest(
      { provider: "openai", apiKey: "k" },
      baseRequest({ model: "gpt-5.5", reasoningMode: "thinking", reasoningEffort: "xhigh", maxOutputTokens: 4000 }),
    );
    expect(gpt55.body).toMatchObject({ reasoning_effort: "xhigh", max_completion_tokens: 4000 });
  });

  it("disables Anthropic thinking per model family in none mode, and enables adaptive thinking otherwise", () => {
    const none = (model: string) => buildLlmHttpRequest(ANTHROPIC, baseRequest({ model, reasoningMode: "none" })).body;
    expect(none("claude-opus-4-8").thinking).toEqual({ type: "disabled" });
    expect(none("claude-haiku-4-5").thinking).toEqual({ type: "disabled" });
    expect(none("claude-sonnet-5-5").thinking).toEqual({ type: "between_tools" });
    const opus55 = none("claude-opus-5-5");
    expect(opus55.thinking).toBeUndefined();
    expect(opus55.output_config).toEqual({ effort: "low" });
    // The 5.6 models answer 400 to `disabled`, and Sonnet 5.6 to `between_tools` too.
    for (const model of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
      expect(none(model)).toMatchObject({ output_config: { effort: "low" } });
      expect(none(model).thinking).toBeUndefined();
    }

    const thinking = buildLlmHttpRequest(
      ANTHROPIC,
      baseRequest({ model: "claude-opus-5-5", reasoningMode: "thinking", reasoningEffort: "xhigh" }),
    ).body;
    expect(thinking.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(thinking.output_config).toEqual({ effort: "xhigh" });

    const legacy = buildLlmHttpRequest(
      ANTHROPIC,
      baseRequest({ model: "claude-haiku-4-5", reasoningMode: "thinking", maxOutputTokens: 2000 }),
    ).body;
    expect(legacy.thinking).toEqual({ type: "enabled", budget_tokens: 16_384 });
    expect(legacy.max_tokens).toBeGreaterThan(16_384);
  });
});

describe("Anthropic Messages streaming", () => {
  it("assembles thinking, text, fragmented tool_use input and normalized usage", async () => {
    const chunks: Step[] = [
      event("message_start", {
        type: "message_start",
        message: {
          id: "msg_1",
          model: "claude-opus-4-8",
          usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50, output_tokens: 1 },
        },
      }),
      event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
      event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Look at " } }),
      event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "the lock." } }),
      event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("ping", { type: "ping" }),
      event("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Race " } }),
      event("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "found." } }),
      event("content_block_stop", { type: "content_block_stop", index: 1 }),
      event("content_block_start", {
        type: "content_block_start",
        index: 2,
        content_block: { type: "tool_use", id: "toolu_1", name: "submit_review", input: {} },
      }),
      event("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "" } }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"findings":[{"line"' },
      }),
      // Split one SSE event across network chunks.
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":":42}]',
      '}"}}\n\n',
      event("content_block_stop", { type: "content_block_stop", index: 2 }),
      event("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 240 } }),
      event("message_stop", { type: "message_stop" }),
    ];
    const { fetch, calls } = recordingFetch(() => sseStream(chunks).response);
    const result = await streamLlm(
      { endpoint: ANTHROPIC, fetch },
      baseRequest({
        model: "claude-opus-4-8",
        reasoningMode: "thinking",
        tools: [{ name: "submit_review", description: "Submit", parameters: { type: "object" } }],
        toolChoice: "required",
        messages: [
          { role: "system", content: "You review pull requests." },
          { role: "user", content: "Review." },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "toolu_0", name: "read_file", arguments: '{"path":"a.ts"}' }],
          },
          { role: "tool", toolCallId: "toolu_0", content: "file body" },
        ],
      }),
    );

    const call = calls[0]!;
    expect(call.url).toBe("https://api.anthropic.com/v1/messages");
    expect(call.headers["x-api-key"]).toBe("sk-ant-secret-key-123");
    expect(call.headers["anthropic-version"]).toBe("2023-06-01");
    expect(call.headers.authorization).toBeUndefined();
    expect(call.body).toMatchObject({
      model: "claude-opus-4-8",
      stream: true,
      system: "You review pull requests.",
      max_tokens: 32_000,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
      tool_choice: { type: "any" },
      tools: [{ name: "submit_review", description: "Submit", input_schema: { type: "object" } }],
    });
    expect(call.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Review." }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_0", name: "read_file", input: { path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_0", content: "file body" }] },
    ]);

    expect(result.reasoning).toBe("Look at the lock.");
    expect(result.reasoningSignature).toBe("sig-1");
    expect(result.text).toBe("Race found.");
    expect(result.toolCalls).toEqual([{ id: "toolu_1", name: "submit_review", arguments: '{"findings":[{"line":42}]}' }]);
    expect(result.finishReason).toBe("tool_calls");
    expect(result.rawFinishReason).toBe("tool_use");
    expect(result.usage).toEqual({ inputTokens: 1050, cachedInputTokens: 900, cacheWritePremiumTokens: 12.5, outputTokens: 240, reasoningTokens: 0 });
    expect(result.protocol).toBe("anthropic-messages");
  });

  it("classifies an in-stream overloaded error as transient and rate limits as concurrency_limit", async () => {
    for (const [type, category] of [
      ["overloaded_error", "transient"],
      ["rate_limit_error", "concurrency_limit"],
    ] as const) {
      const { fetch } = recordingFetch(
        () =>
          sseStream([
            event("message_start", { type: "message_start", message: { id: "m", usage: { input_tokens: 1 } } }),
            event("error", { type: "error", error: { type, message: "busy" } }),
          ]).response,
      );
      const error = await streamLlm({ endpoint: ANTHROPIC, fetch }, baseRequest({ model: "claude-opus-4-8" })).catch(
        (e: unknown) => e,
      );
      expect((error as LlmError).category).toBe(category);
    }
  });
});

describe("stream hedging", () => {
  it("keeps the primary running when the endpoint has no spare transport slot", async () => {
    const { fetch, calls } = recordingFetch(() => sseStream(openAiTextStream("primary", [{ delay: 40 }])).response);
    let checks = 0;
    const res = await streamLlm({ endpoint: OPENDESIGN, fetch, tryHedge: async () => { checks++; return false; } },
      baseRequest({ hedgeAfterMs: 5 }));
    expect(checks).toBe(1);
    expect(calls).toHaveLength(1);
    expect(res.hedged).toBe(false);
  });

  it("launches a duplicate when the first event is late; first stream to emit wins and aborts the sibling", async () => {
    const streams: ScriptedStream[] = [];
    const { fetch, calls } = recordingFetch((_call, index) => {
      const stream =
        index === 0
          ? sseStream(openAiTextStream("slow primary", [{ delay: 1_000 }]))
          : sseStream(openAiTextStream("fast hedge"));
      streams.push(stream);
      return stream.response;
    });
    const started = Date.now();
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ hedgeAfterMs: 30, deadlineMs: 5_000 }));

    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toEqual(calls[0]!.body);
    expect(result.text).toBe("fast hedge");
    expect(result.hedged).toBe(true);
    expect(result.winner).toBe("hedge");
    expect(result.attempts).toBe(2);
    expect(Date.now() - started).toBeLessThan(800);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[1]!.signal.aborted).toBe(false);
    await sleep(10);
    expect(streams[0]!.cancelled()).toBe(true);
  });

  it("keeps the primary when it emits first even after the hedge was launched", async () => {
    const { fetch, calls } = recordingFetch((call, index) =>
      index === 0
        ? sseStream(openAiTextStream("primary", [{ delay: 60 }])).response
        : hangUntilAborted(call.signal),
    );
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ hedgeAfterMs: 20 }));
    expect(calls).toHaveLength(2);
    expect(result.text).toBe("primary");
    expect(result.hedged).toBe(true);
    expect(result.winner).toBe("primary");
    expect(calls[1]!.signal.aborted).toBe(true);
  });

  it("does not hedge when the first event arrives in time", async () => {
    const { fetch, calls } = recordingFetch(() => sseStream(openAiTextStream("quick")).response);
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ hedgeAfterMs: 200 }));
    await sleep(250);
    expect(calls).toHaveLength(1);
    expect(result.hedged).toBe(false);
    expect(result.winner).toBe("primary");
  });

  it("waits for the hedge when the primary fails after the hedge was launched", async () => {
    const { fetch } = recordingFetch(async (_call, index) => {
      if (index === 0) {
        await sleep(60);
        return new Response("upstream reset", { status: 502 });
      }
      return sseStream(openAiTextStream("rescued", [{ delay: 80 }])).response;
    });
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ hedgeAfterMs: 20 }));
    expect(result.text).toBe("rescued");
    expect(result.winner).toBe("hedge");
  });
});

describe("deadlines and cancellation", () => {
  it("aborts with a timeout error when the request hangs past the deadline", async () => {
    const { fetch, calls } = recordingFetch((call) => hangUntilAborted(call.signal));
    const started = Date.now();
    const error = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ deadlineMs: 50 })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect((error as LlmError).category).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(calls[0]!.signal.aborted).toBe(true);
  });

  it("aborts a stream that stalls mid-body and cancels its reader", async () => {
    const stream = sseStream([
      data({ choices: [{ index: 0, delta: { content: "start" } }] }),
      { delay: 2_000 },
      data("[DONE]"),
    ]);
    const { fetch } = recordingFetch(() => stream.response);
    const error = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ deadlineMs: 80, hedgeAfterMs: 10 })).catch(
      (e: unknown) => e,
    );
    expect((error as LlmError).category).toBe("timeout");
    await sleep(10);
    expect(stream.cancelled()).toBe(true);
  });

  it("does not keep a deadline timer alive after success", async () => {
    const { fetch } = recordingFetch(() => sseStream(openAiTextStream("fine")).response);
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ deadlineMs: 30 }));
    await sleep(60); // the deadline passing later must not abort or throw anything
    expect(result.text).toBe("fine");
  });

  it("rejects with the caller's abort reason", async () => {
    const controller = new AbortController();
    const { fetch, calls } = recordingFetch((call) => hangUntilAborted(call.signal));
    const pending = streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ signal: controller.signal }));
    setTimeout(() => controller.abort(new Error("review cancelled")), 20);
    await expect(pending).rejects.toThrow("review cancelled");
    expect(calls[0]!.signal.aborted).toBe(true);
  });
});

describe("error classification", () => {
  it("classifies 400 tier_limit_exceeded as concurrency_limit with the reset time, never bad_request", async () => {
    const body = JSON.stringify({
      error: {
        type: "tier_limit_exceeded",
        message: "Concurrency limit reached for plan Go (10). Try again later.",
        reset_in_seconds: 7,
      },
    });
    const { fetch } = recordingFetch(() => new Response(body, { status: 400, headers: { "content-type": "application/json" } }));
    const error = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    const llmError = error as LlmError;
    expect(llmError.category).toBe("concurrency_limit");
    expect(llmError.status).toBe(400);
    expect(llmError.retryAfterMs).toBe(7_000);
    expect(llmError.code).toBe("tier_limit_exceeded");
    expect(llmError.retryable).toBe(true);
  });

  it('treats a 400 "concurrency limit" message and 429s as concurrency_limit', () => {
    expect(classifyHttpError(400, '{"error":{"message":"concurrency limit exceeded, retry in 3s"}}').category).toBe(
      "concurrency_limit",
    );
    expect(classifyHttpError(400, '{"error":{"message":"concurrency limit exceeded, retry in 3s"}}').retryAfterMs).toBe(3_000);
    const rateLimited = classifyHttpError(429, "slow down", new Headers({ "retry-after": "12" }));
    expect(rateLimited.category).toBe("concurrency_limit");
    expect(rateLimited.retryAfterMs).toBe(12_000);
    const now = Date.parse("2026-12-16T10:00:00Z");
    expect(
      classifyHttpError(429, "{}", new Headers({ "anthropic-ratelimit-requests-reset": "2026-12-16T10:00:30Z" }), now)
        .retryAfterMs,
    ).toBe(30_000);
    expect(parseRetryAfterMs(new Headers({ "x-ratelimit-reset-requests": "1m30s" }), "")).toBe(90_000);
  });

  it("classifies a spent plan quota as quota_exhausted, never as a concurrency refusal to wait out", () => {
    const paid = classifyHttpError(402, '{"error":{"message":"Payment required"}}');
    expect(paid.category).toBe("quota_exhausted");
    expect(paid.retryable).toBe(false);
    const insufficient = classifyHttpError(429, '{"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}');
    expect(insufficient.category).toBe("quota_exhausted");
    const spent = classifyHttpError(429, '{"error":{"message":"Quota exhausted for this plan","reset_in_seconds":3600}}');
    expect(spent.category).toBe("quota_exhausted");
    expect(spent.retryAfterMs).toBe(3_600_000);
    expect(classifyHttpError(400, '{"error":{"message":"5-hour usage limit reached"}}').category).toBe("quota_exhausted");
    // A 429 with only broad wording is a rate limit to wait out, not a spent plan.
    expect(classifyHttpError(429, '{"error":{"message":"usage limit reached, slow down"}}').category).toBe("concurrency_limit");
    expect(classifyHttpError(429, "slow down").category).toBe("concurrency_limit");
    // Concurrency signals keep winning, whatever else the body says.
    expect(
      classifyHttpError(400, '{"error":{"type":"tier_limit_exceeded","message":"Concurrency limit reached for plan Go (10)"}}').category,
    ).toBe("concurrency_limit");
    // Credentials stay an auth problem even when the message mentions billing.
    expect(classifyHttpError(403, '{"error":{"message":"billing is not active"}}').category).toBe("auth_error");
  });

  it("classifies an in-stream quota error as quota_exhausted, and a stream rate limit as concurrency", () => {
    expect(classifyStreamError({ error: { type: "insufficient_quota", message: "quota exceeded" } }).category).toBe("quota_exhausted");
    expect(classifyStreamError({ error: { message: "Out of credits for this plan" } }).category).toBe("quota_exhausted");
    expect(classifyStreamError({ error: { type: "tier_limit_exceeded", message: "busy" } }).category).toBe("concurrency_limit");
    expect(classifyStreamError({ error: { type: "rate_limit_error", message: "usage limit, slow down" } }).category).toBe(
      "concurrency_limit",
    );
  });

  it("classifies auth, transient, timeout and plain bad requests", () => {
    expect(classifyHttpError(401, '{"error":{"message":"bad key Bearer sk-abcdefghijkl"}}').category).toBe("auth_error");
    expect(classifyHttpError(401, '{"error":{"message":"bad key Bearer sk-abcdefghijkl"}}').message).not.toContain(
      "sk-abcdefghijkl",
    );
    expect(classifyHttpError(503, "unavailable").category).toBe("transient");
    expect(classifyHttpError(529, '{"type":"error","error":{"type":"overloaded_error"}}').category).toBe("transient");
    expect(classifyHttpError(504, "gateway timeout").category).toBe("timeout");
    const bad = classifyHttpError(400, '{"error":{"message":"messages: field required","type":"invalid_request_error"}}');
    expect(bad.category).toBe("bad_request");
    expect(bad.retryable).toBe(false);
  });
});

describe("presets", () => {
  // https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-30): input / cache read / output.
  it.each([
    ["claude-fable-5-2", 8, 0.2, 40], ["claude-mythos-5-2", 8, 0.2, 40], ["claude-fable-5-1", 10, 0.25, 50], ["claude-mythos-5-1", 10, 0.25, 50],
    ["claude-fable-5", 10, 1, 50], ["claude-mythos-5", 10, 1, 50],
    ["claude-opus-5-6", 4, 0.2, 20], ["claude-opus-5-5", 4, 0.2, 20], ["claude-opus-5", 5, 0.5, 25],
    ["claude-opus-4-8", 5, 0.5, 25], ["claude-opus-4-7", 5, 0.5, 25], ["claude-opus-4-6", 5, 0.5, 25], ["claude-opus-4-5-20251101", 5, 0.5, 25],
    ["claude-opus-4-1-20250805", 15, 1.5, 75], ["claude-opus-4-20250514", 15, 1.5, 75],
    ["claude-sonnet-5-6", 2, 0.1, 10], ["claude-sonnet-5-5", 2, 0.1, 10], ["claude-sonnet-5", 2, 0.2, 10],
    ["claude-sonnet-4-6", 3, 0.3, 15], ["claude-sonnet-4-5", 3, 0.3, 15],
    ["claude-haiku-5-5", 0.1, 0.01, 0.5], ["claude-haiku-4-5", 1, 0.1, 5],
  ])("prices %s as Anthropic does", (model, inputUsdPerMillion, cachedInputUsdPerMillion, outputUsdPerMillion) => {
    expect(modelPricing("anthropic", model)).toEqual({ inputUsdPerMillion, cachedInputUsdPerMillion, outputUsdPerMillion });
  });

  it("prices a whole Haiku 5.5 call higher once its prompt passes 100,000 tokens, cache reads included", () => {
    const usd = (inputTokens: number) => estimateCallCost(
      { provider: "anthropic", costScale: 1 }, "claude-haiku-5-5", { inputTokens, cachedInputTokens: 90_000, outputTokens: 1_000, reasoningTokens: 0 },
    ).estimatedUsd;
    expect(usd(100_000)).toBeCloseTo((10_000 * 0.1 + 90_000 * 0.01 + 1_000 * 0.5) / 1e6, 12);
    expect(usd(100_001)).toBeCloseTo((10_001 * 0.5 + 90_000 * 0.05 + 1_000 * 2.5) / 1e6, 12);
  });

  it("exposes OpenDesign plan concurrency and model credit multipliers", () => {
    expect(planConcurrency({ provider: "opendesign", plan: "go" })).toBe(10);
    expect(planConcurrency({ provider: "opendesign", plan: "plus" })).toBe(20);
    expect(planConcurrency({ provider: "opendesign", plan: "pro" })).toBe(30);
    expect(planConcurrency({ provider: "opendesign", plan: "Max" })).toBe(50);
    expect(planConcurrency({ provider: "opendesign", plan: "go", concurrency: 4 })).toBe(4);
    expect(creditMultiplier("opendesign", "deepseek-v4.1-flash-eco")).toBe(0.27);
    expect(creditMultiplier("opendesign", "deepseek-v4.1-flash")).toBe(0.5);
    expect(creditMultiplier("opendesign", "some-other-model")).toBe(1);
    // The 1214 snapshots have multipliers of their own; Eco's discount does not reach its snapshot.
    expect(creditMultiplier("opendesign", "deepseek-v4.1-flash-eco-1214")).toBe(1);
    expect(creditMultiplier("opendesign", "deepseek-v4.1-flash-1214")).toBe(0.42);
  });

  it("builds Cloudflare URLs and gateway auth, and redacts secrets", () => {
    const gateway = buildLlmHttpRequest(
      { provider: "cloudflare-gateway", accountId: "acc", gatewayId: "gw", apiKey: "sk-provider-key", gatewayToken: "cf-token" },
      baseRequest({ model: "openai/gpt-5.5", reasoningMode: "none" }),
    );
    expect(gateway.url).toBe("https://gateway.ai.cloudflare.com/v1/acc/gw/compat/chat/completions");
    expect(gateway.headers["cf-aig-authorization"]).toBe("Bearer cf-token");
    expect(gateway.body.reasoning_effort).toBe("none");
    expect(redactHeaders(gateway.headers)).toMatchObject({
      authorization: "[redacted]",
      "cf-aig-authorization": "[redacted]",
      "content-type": "application/json",
    });

    const workersAi = buildLlmHttpRequest(
      { provider: "workers-ai", accountId: "acc", apiKey: "cf" },
      baseRequest({ model: "@cf/meta/llama-4-scout", reasoningMode: "none" }),
    );
    expect(workersAi.url).toBe("https://api.cloudflare.com/client/v4/accounts/acc/ai/v1/chat/completions");
    expect(workersAi.body.reasoning_effort).toBeUndefined();

    expect(() => buildLlmHttpRequest({ provider: "workers-ai", apiKey: "cf" }, baseRequest())).toThrow(LlmError);
    expect(() => buildLlmHttpRequest({ provider: "openai-compatible" }, baseRequest())).toThrow(LlmError);
  });
});

describe("DSML tool-call recovery", () => {
  it("accepts tokenizer variants and keeps non-JSON values as strings", () => {
    const text = [
      "<｜｜DSML｜｜ calls>",
      '<｜｜DSML｜｜ invoke name="submit_verdict">',
      '<｜｜DSML｜｜ parameter name="verdict" string="true">fixed</｜｜DSML｜｜ parameter>',
      '<｜｜DSML｜｜ parameter name="explanation">src/a.ts:4 clamps it.</｜｜DSML｜｜ parameter>',
      '<||DSML|| parameter name="lines" string="false">[3, 4]</||DSML|| parameter>',
      "</｜｜DSML｜｜ invoke>",
      "</｜｜DSML｜｜ calls>",
    ].join("\n");
    expect(recoverDsmlToolCalls(text)).toEqual({
      toolCalls: [{ id: "dsml_0", name: "submit_verdict", arguments: '{"verdict":"fixed","explanation":"src/a.ts:4 clamps it.","lines":[3,4]}' }],
      text: "",
    });
  });

  it("releases a held-back angle bracket that never became markup", async () => {
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          data({ choices: [{ index: 0, delta: { content: "use a <" } }] }),
          data({ choices: [{ index: 0, delta: { content: "|" } }] }),
          data({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }] }),
          data("[DONE]"),
        ]).response,
    );
    const deltas: LlmStreamDelta[] = [];
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ onDelta: (d) => deltas.push(d) }));
    expect(result.text).toBe("use a <|");
    expect(deltas.map((d) => (d.type === "text" ? d.text : "")).join("")).toBe("use a <|");
    expect(streamableLength("ok <｜DS")).toEqual({ length: 3, markup: false });
    expect(streamableLength("ok <｜DSML｜invoke")).toEqual({ length: 3, markup: true });
  });

  it("streams prose that follows recovered markup so live text matches the final text", async () => {
    const block = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="read_file">\n<｜DSML｜parameter name="path" string="true">a.ts</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>';
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          data({ choices: [{ index: 0, delta: { content: "Before.\n" + block.slice(0, 40) } }] }),
          data({ choices: [{ index: 0, delta: { content: block.slice(40) + "\nAfter." } }] }),
          data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          data("[DONE]"),
        ]).response,
    );
    const deltas: LlmStreamDelta[] = [];
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ onDelta: (d) => deltas.push(d) }));
    expect(result.toolCalls).toEqual([{ id: "dsml_0", name: "read_file", arguments: '{"path":"a.ts"}' }]);
    expect(result.text).toBe("Before.\n\nAfter.");
    expect(deltas.map((d) => (d.type === "text" ? d.text : "")).join("")).toBe(result.text);
  });

  it("streams the recovered tail even when the final text trims leading whitespace", async () => {
    const block = '<｜DSML｜invoke name="read_file">\n<｜DSML｜parameter name="path" string="true">a.ts</｜DSML｜parameter>\n</｜DSML｜invoke>';
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          data({ choices: [{ index: 0, delta: { content: "\n  Before. " + block + " After." } }] }),
          data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          data("[DONE]"),
        ]).response,
    );
    const deltas: LlmStreamDelta[] = [];
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ onDelta: (d) => deltas.push(d) }));
    const live = deltas.map((d) => (d.type === "text" ? d.text : "")).join("");
    expect(result.text).toBe("Before.  After.");
    expect(live).not.toMatch(/DSML/);
    expect(live.trim()).toBe(result.text);
  });

  it("drops a wrapper whose closing tag never arrived and never coerces untyped prose", () => {
    const text = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="submit_verdict">\n<｜DSML｜parameter name="verdict">fixed</｜DSML｜parameter>\n<｜DSML｜parameter name="explanation">true</｜DSML｜parameter>\n<｜DSML｜parameter name="line">12</｜DSML｜parameter>\n</｜DSML｜invoke>';
    const recovered = recoverDsmlToolCalls(text)!;
    expect(recovered.text).toBe("");
    expect(JSON.parse(recovered.toolCalls[0]!.arguments)).toEqual({ verdict: "fixed", explanation: "true", line: 12 });
  });

  it("leaves plain text and truncated markup alone", () => {
    expect(recoverDsmlToolCalls("No tools here.")).toBeNull();
    expect(recoverDsmlToolCalls('<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="search_files">')).toBeNull();
    expect(hasDsmlMarkup('<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="search_files">')).toBe(true);
  });

  const live = async (chunks: string[]) => {
    const { fetch } = recordingFetch(
      () => sseStream([...chunks.map((content) => data({ choices: [{ index: 0, delta: { content } }] })), data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), data("[DONE]")]).response,
    );
    const deltas: LlmStreamDelta[] = [];
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ onDelta: (d) => deltas.push(d) }));
    return { result, text: deltas.map((d) => (d.type === "text" ? d.text : "")).join("") };
  };

  it("never shows a native token split across chunks, whatever the split", async () => {
    const text = 'Checking.\n<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read_file\n```json\n{"path":"a.ts"}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>\nDone.';
    for (const size of [1, 2, 3, 5, 7, 11]) {
      const run = await live(text.match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!);
      expect(run.result.toolCalls).toEqual([{ id: "dsml_0", name: "read_file", arguments: '{"path":"a.ts"}' }]);
      expect(run.result.text).toBe("Checking.\n\nDone.");
      expect(run.text).toBe(run.result.text);
    }
    for (let end = 1; end <= "<｜tool▁calls▁begin｜>".length - 1; end++) {
      expect(streamableLength("ok <｜tool▁calls▁begin｜>".slice(0, 3 + end))).toEqual({ length: 3, markup: false });
    }
    expect(streamableLength("a < b and <title>").length).toBe("a < b and <title>".length);
  });

  it.each([
    ["a DSML call in a fence", '```\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="read_file">\n<｜DSML｜parameter name="path" string="true">a.ts</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>\n```'],
    ["a DSML call in a code span", '`<｜DSML｜invoke name="read_file"></｜DSML｜invoke>`'],
    ["a native call in a code span", '`<｜tool▁call▁begin｜>read_file<｜tool▁sep｜>{}<｜tool▁call▁end｜>`'],
  ])("leaves %s as text", async (_, quoted) => {
    const text = `The parser reads this:\n${quoted}\nas a call.`;
    expect(recoverTextToolCalls(text)).toBeNull();
    const run = await live([text.slice(0, 30), text.slice(30)]);
    expect(run.result.toolCalls).toEqual([]);
    expect(run.result.text).toBe(text);
    expect(run.text).toBe(text);
    // A real call after it still counts, and the quote stays.
    const both = await live([text, '\n<｜DSML｜invoke name="search_files">\n<｜DSML｜parameter name="q">```ts\nx\n```</｜DSML｜parameter>\n</｜DSML｜invoke>']);
    expect(both.result.toolCalls).toEqual([{ id: "dsml_0", name: "search_files", arguments: JSON.stringify({ q: "```ts\nx\n```" }) }]);
    expect(both.result.text).toBe(text);
    expect(both.text).toBe(text);
  });

  it("never rewrites structured tool calls", async () => {
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          data({ choices: [{ index: 0, delta: { content: 'See <｜DSML｜invoke name="x"></｜DSML｜invoke>' } }] }),
          data({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", function: { name: "read_file", arguments: "{}" } }] } }] }),
          data({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
          data("[DONE]"),
        ]).response,
    );
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest());
    expect(result.toolCalls).toEqual([{ id: "call_a", name: "read_file", arguments: "{}" }]);
    expect(result.text).toContain("DSML");
  });
});

// -------------------------------------------------------------------------------------------------
// DeepSeek failure shapes seen in production and in live calls through OpenDesign (deepseek-v4.1-flash, openai-chat,
// streaming). Each fixture mirrors one recorded shape; the review stages read every completion through
// `readStructured` / `runStructured`.
// -------------------------------------------------------------------------------------------------

const SUBMIT: LlmToolDefinition = {
  name: "submit_review",
  description: "Submit the review.",
  parameters: { type: "object", properties: { findings: { type: "array" }, summary: { type: "string" } }, required: ["findings"] },
};

function parseFindings(payloads: readonly ToolPayload[]): ParseResult<{ findings: unknown[]; summary?: string }> {
  for (const p of payloads) {
    try {
      const value = JSON.parse(p.raw) as { findings?: unknown; summary?: string };
      if (Array.isArray(value.findings)) return { ok: true, value: { findings: value.findings, ...(value.summary ? { summary: value.summary } : {}) } };
    } catch {
      return { ok: false, error: "submit_review arguments are not valid JSON", malformed: true };
    }
  }
  return { ok: false, error: "submit_review has no findings array", malformed: false };
}

const reading = { tool: SUBMIT, key: "findings", parse: parseFindings };

/** One reasoning chunk per step, then an optional finish and usage. */
function reasoningOnly(chunks: number, finish: string | null, completionTokens: number): Step[] {
  return [
    ...Array.from({ length: chunks }, (_, i) =>
      data({ id: "r1", model: "deepseek-v4.1-flash", choices: [{ index: 0, delta: { reasoning_content: `Where is the injected bug? Checking hunk ${i}. ` } }] }),
    ),
    data({
      id: "r1",
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: { prompt_tokens: 9000, completion_tokens: completionTokens, completion_tokens_details: { reasoning_tokens: completionTokens } },
    }),
    data("[DONE]"),
  ];
}

describe("DeepSeek failure shapes", () => {
  it("gives a thinking call room to reason on DeepSeek, keeps non-thinking caps, and caps the reserve", () => {
    const thinking = buildLlmHttpRequest(OPENDESIGN, baseRequest({ maxOutputTokens: 4_096 }));
    expect(thinking.body.max_tokens).toBe(7_168); // 4k answer + 3k reasoning reserve
    const plain = buildLlmHttpRequest(OPENDESIGN, baseRequest({ maxOutputTokens: 4_096, reasoningMode: "none" }));
    expect(plain.body.max_tokens).toBe(4_096);
    expect(effectiveOutputCap(OPENDESIGN, "deepseek-v4.1-flash", 64_000, true)).toBe(65_536);
    // The non-eco 1214 snapshot rejects more than 32k output tokens, so the reasoning reserve stops there; the eco
    // snapshot keeps the DeepSeek ceiling.
    expect(effectiveOutputCap(OPENDESIGN, "deepseek-v4.1-flash-1214", 30_000, true)).toBe(32_000);
    // A model's own limit is hard: an explicit request above it is clamped too, thinking or not.
    expect(effectiveOutputCap(OPENDESIGN, "deepseek-v4.1-flash-1214", 60_000, false)).toBe(32_000);
    expect(effectiveOutputCap(OPENDESIGN, "deepseek-v4.1-flash", 100_000, false)).toBe(65_536);
    expect(effectiveOutputCap(OPENDESIGN, "deepseek-v4.1-flash-eco-1214", 30_000, true)).toBe(33_072);
    expect(resolveModelProfile(OPENDESIGN, "deepseek-v4.1-flash-eco-1214")).toMatchObject({ openEndedThinking: false, creditMultiplier: 1 });
    // Models without a reserve keep the requested cap.
    expect(effectiveOutputCap({ provider: "openai" }, "gpt-5.2", 4_096, true)).toBe(4_096);
  });

  it("runs open-ended review turns without thinking on DeepSeek unless opted in, and grades one draft per critique call", () => {
    expect(openEndedReasoning(OPENDESIGN, "deepseek-v4.1-flash", "medium")).toBe("none");
    expect(openEndedReasoning(OPENDESIGN, "deepseek-v4.1-flash-eco", undefined)).toBe("none");
    expect(openEndedReasoning(OPENDESIGN, "deepseek-v4.1-flash", "medium", true)).toBe("medium");
    expect(openEndedReasoning({ provider: "openai" }, "gpt-5.2", "medium")).toBe("medium");
    expect(resolveModelProfile(OPENDESIGN, "deepseek-v4.1-flash")).toMatchObject({ openEndedThinking: false, creditMultiplier: 0.5 });
  });

  it("reads reasoning that hit the cap (finish_reason length) as a length miss and never repairs it", async () => {
    const { fetch } = recordingFetch(() => sseStream(reasoningOnly(6, "length", 8_192)).response);
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ tools: [SUBMIT], toolChoice: "auto", maxOutputTokens: 8_192 }));
    expect(result).toMatchObject({ finishReason: "length", text: "", toolCalls: [] });
    expect(result.reasoning).toContain("injected bug");
    expect(readStructured(result, reading)).toMatchObject({ ok: false, code: "length" });
    let repairs = 0;
    const outcome = await runStructured({
      ...reading,
      primary: async () => ({ ok: true, result }),
      repair: async () => {
        repairs += 1;
        return null;
      },
    });
    expect(outcome).toMatchObject({ ok: false, code: "length" });
    expect(repairs).toBe(0);
  });

  it("reads finish_reason null with the whole cap spent and no answer as length, not as an empty answer", async () => {
    // Thinking request with a 4 096 answer cap: 7 168 tokens sent as max_tokens, all spent on reasoning.
    const { fetch, calls } = recordingFetch(() => sseStream(reasoningOnly(4, null, 7_168)).response);
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ tools: [SUBMIT], maxOutputTokens: 4_096 }));
    expect(calls[0]!.body.max_tokens).toBe(7_168);
    expect(result.finishReason).toBe("length");
    expect(readStructured(result, reading)).toMatchObject({ ok: false, code: "length" });

    // A short reasoning-only answer is a missing tool call, and reasoning alone is never "repaired" into a clean result.
    const short = recordingFetch(() => sseStream(reasoningOnly(2, null, 300)).response);
    const brief = await streamLlm({ endpoint: OPENDESIGN, fetch: short.fetch }, baseRequest({ tools: [SUBMIT], maxOutputTokens: 4_096 }));
    expect(brief.finishReason).toBe("stop");
    let repairs = 0;
    const outcome = await runStructured({
      ...reading,
      primary: async () => ({ ok: true, result: brief }),
      repair: async () => {
        repairs += 1;
        return null;
      },
    });
    expect(outcome).toMatchObject({ ok: false, code: "no_tool_call" });
    expect(repairs).toBe(0);
  });

  it("recovers a DSML call written inside reasoning_content when the answer is empty", async () => {
    const call = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="submit_review">\n<｜DSML｜parameter name="findings" string="false">[]</｜DSML｜parameter>\n<｜DSML｜parameter name="summary" string="true">Adds tax.</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>';
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          data({ choices: [{ index: 0, delta: { reasoning_content: "Nothing to report. " } }] }),
          data({ choices: [{ index: 0, delta: { reasoning_content: call } }] }),
          data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
          data("[DONE]"),
        ]).response,
    );
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ tools: [SUBMIT] }));
    expect(result.toolCalls).toEqual([{ id: "reasoning_0", name: "submit_review", arguments: '{"findings":[],"summary":"Adds tax."}' }]);
    expect(readStructured(result, reading)).toMatchObject({ ok: true, source: "reasoning_markup", value: { findings: [], summary: "Adds tax." } });
  });

  it("recovers DeepSeek's native tool-call tokens streamed as content", async () => {
    const native = '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>submit_review\n```json\n{"findings":[],"summary":"Adds tax."}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>';
    const { fetch } = recordingFetch(() => sseStream(openAiTextStream(native)).response);
    const deltas: LlmStreamDelta[] = [];
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ tools: [SUBMIT], onDelta: (d) => deltas.push(d) }));
    expect(result.toolCalls).toEqual([{ id: "dsml_0", name: "submit_review", arguments: '{"findings":[],"summary":"Adds tax."}' }]);
    expect(result.text).toBe("");
    expect(result.finishReason).toBe("tool_calls");
    expect(deltas.some((d) => d.type === "text" && d.text.includes("tool▁"))).toBe(false);
  });

  it("reads a JSON answer in prose when a named tool_choice was ignored in thinking mode", async () => {
    const prose = 'I reviewed the diff.\n\n```json\n{"findings": [{"path": "a.ts", "line": 3}], "summary": "Adds tax."}\n```\n\nLet me know if you need more.';
    const { fetch, calls } = recordingFetch(() => sseStream(openAiTextStream(prose)).response);
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ tools: [SUBMIT], toolChoice: { name: "submit_review" } }));
    expect(calls[0]!.body.tool_choice).toEqual({ type: "function", function: { name: "submit_review" } });
    expect(result.toolCalls).toEqual([]);
    expect(readStructured(result, reading)).toMatchObject({ ok: true, source: "text_json", value: { findings: [{ path: "a.ts", line: 3 }] } });
  });

  it("repairs tool arguments with unescaped quotes, raw newlines and trailing prose (non-thinking, 10 KB answers)", async () => {
    const broken = '{"findings":[{"path":"a.ts","line":3,"evidence":"const s = "hello";","body":"First line\nsecond line","title":"Quote"}],"summary":"Adds "quoted" output."} Hope this helps!';
    const { fetch } = recordingFetch(
      () =>
        sseStream([
          data({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_0", type: "function", function: { name: "submit_review", arguments: broken.slice(0, 40) } }] } }] }),
          data({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: broken.slice(40) } }] } }] }),
          data({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
          data("[DONE]"),
        ]).response,
    );
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch }, baseRequest({ reasoningMode: "none", tools: [SUBMIT] }));
    expect(() => JSON.parse(result.toolCalls[0]!.arguments)).toThrow();
    const read = readStructured(result, reading);
    expect(read).toMatchObject({ ok: true, source: "json_repair", truncated: false });
    expect(read.ok && read.value).toEqual({
      findings: [{ path: "a.ts", line: 3, evidence: 'const s = "hello";', body: "First line\nsecond line", title: "Quote" }],
      summary: 'Adds "quoted" output.',
    });
  });

  it("keeps the complete entries of arguments cut off by the output cap and drops the incomplete one", () => {
    const cut = '{"findings":[{"path":"a.ts","line":3,"title":"Kept"},{"path":"b.ts","line":9,"title":"Cut off mid';
    const result: Completion = { toolCalls: [{ id: "call_0", name: "submit_review", arguments: cut }], text: "", reasoning: "", finishReason: "length" };
    expect(toolPayloads(result, "submit_review", "findings")[0]).toMatchObject({ repaired: "truncated" });
    expect(readStructured(result, reading)).toMatchObject({ ok: true, truncated: true, value: { findings: [{ path: "a.ts", line: 3, title: "Kept" }] } });
    // Never completes a value: a cut inside the only entry leaves nothing to read.
    expect(repairJson('{"summary":"Adds ta')).toBeNull();
    // Quotes that look like structure inside code stay literal.
    expect(JSON.parse(repairJson('{"evidence":"const o = {k: "v"}","line":1}')!.text)).toEqual({ evidence: 'const o = {k: "v"}', line: 1 });
    expect(JSON.parse(repairJson('{"evidence":"call("a", "b")","line":2}')!.text)).toEqual({ evidence: 'call("a", "b")', line: 2 });
  });

  it("keeps findings apart when one ends in a trailing comma", () => {
    const finding = (path: string, comma = "") => `{"path":"${path}","line":3,"title":"T","body":"Text of ${path}."${comma}}`;
    for (const [first, second] of [[",", ""], ["", ","], [",", ","], [" , ", ""]]) {
      const repaired = repairJson(`{"findings":[${finding("a.ts", first)},${finding("b.ts", second)}]}`);
      expect(repaired?.truncated).toBe(false);
      expect((JSON.parse(repaired!.text) as { findings: { path: string; body: string }[] }).findings.map((f) => [f.path, f.body])).toEqual([["a.ts", "Text of a.ts."], ["b.ts", "Text of b.ts."]]);
    }
    // The same characters inside quoted code are not an end.
    expect(JSON.parse(repairJson('{"findings":[{"evidence":"f({k: "v",}) runs","line":1}]}')!.text)).toEqual({ findings: [{ evidence: 'f({k: "v",}) runs', line: 1 }] });
  });

  it("keeps fenced arguments whose text holds a code fence", () => {
    const value = { findings: [{ path: "a.ts", line: 3, body: "ok" }, { path: "b.ts", line: 9, body: "Use:\n```ts\nfoo()\n```\nand run it." }] };
    const json = JSON.stringify(value, null, 1);
    for (const raw of [json, json.replace(/\\n/g, "\n")]) {
      for (const close of ["\n```", "```\n", ""]) {
        expect(JSON.parse(repairJson("```json\n" + raw + close)!.text)).toEqual(value);
      }
    }
    // Cut off by the output cap, then closed by the fence.
    expect(repairJson('```json\n{"findings":[{"path":"a.ts","line":3}],"count":1\n```')).toEqual({ text: '{"findings":[{"path":"a.ts","line":3}],"count":1}', truncated: true });
  });

  it("makes one non-thinking repair call for prose, and treats an inconclusive conversion as a miss", async () => {
    const prose: Completion = { toolCalls: [], text: "No defects: the change only renames a variable.", reasoning: "long analysis", finishReason: "stop" };
    const converted = (args: unknown): Completion => ({
      toolCalls: [{ id: "call_0", name: "submit_review", arguments: JSON.stringify(args) }],
      text: "",
      reasoning: "",
      finishReason: "tool_calls",
    });
    const seen: string[] = [];
    const ok = await runStructured({
      ...reading,
      primary: async () => ({ ok: true, result: prose }),
      repair: async (messages, tool) => {
        seen.push(messages[1]!.content as string);
        expect(Object.keys((tool.parameters as { properties: object }).properties)).toContain("inconclusive");
        return { ok: true, result: converted({ findings: [], summary: "Renames a variable." }) };
      },
    });
    expect(ok).toMatchObject({ ok: true, source: "repair", value: { findings: [] } });
    expect(seen[0]).toContain("only renames a variable");
    // The converter sees the answer, never the reasoning.
    expect(seen[0]).not.toContain("long analysis");

    const stuck = await runStructured({
      ...reading,
      primary: async () => ({ ok: true, result: { ...prose, text: "First I will look at the callers of computeTax, then" } }),
      repair: async () => ({ ok: true, result: converted({ findings: [], inconclusive: true }) }),
    });
    expect(stuck).toMatchObject({ ok: false, code: "inconclusive" });
  });

  it("waits longer for the first event than between events", async () => {
    const late = () => sseStream([{ delay: 150 }, ...openAiTextStream("done")]).response;
    const patient = recordingFetch(late);
    const result = await streamLlm({ endpoint: OPENDESIGN, fetch: patient.fetch }, baseRequest({ idleTimeoutMs: 60, firstEventTimeoutMs: 1_000 }));
    expect(result.text).toBe("done");
    const strict = recordingFetch(late);
    const error = await streamLlm({ endpoint: OPENDESIGN, fetch: strict.fetch }, baseRequest({ idleTimeoutMs: 60 })).catch((e: unknown) => e);
    expect((error as LlmError).category).toBe("timeout");
  });

  it("strips tool markup outside code, keeps quoted markup, and cuts an unclosed call", () => {
    const quoted = "The parser chokes on `<｜DSML｜invoke name=\"x\">` input.";
    expect(stripToolMarkup(quoted)).toBe(quoted);
    expect(stripToolMarkup('Checking.\n<｜DSML｜function_calls>\n<｜DSML｜invoke name="search_files">\n<｜DSML｜parameter name="pattern" string="true">x')).toBe("Checking.");
    expect(stripToolMarkup("Answer first.\n<｜tool▁call▁begin｜>read_file<｜tool▁sep｜>{}<｜tool▁call▁end｜>\nThen more.")).toBe("Answer first.\n\nThen more.");
  });
});

describe("refusalBackoffMs", () => {
  it("waits for the provider's reported reset, with a little jitter", () => {
    expect(refusalBackoffMs(1, 2_000, () => 0)).toBe(2_000);
    expect(refusalBackoffMs(3, 2_000, () => 1)).toBe(2_400);
    expect(refusalBackoffMs(1, 120_000, () => 0)).toBe(30_000);
    expect(refusalBackoffMs(1, 29_000, () => 1)).toBe(30_000);
  });

  it("backs off exponentially without a reset, capped at about 8 s", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => refusalBackoffMs(n, undefined, () => 0.5))).toEqual([1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
    expect(refusalBackoffMs(9, undefined, () => 1)).toBe(8_000);
    expect(refusalBackoffMs(1, undefined, () => 0)).toBe(500);
  });
});

it("caches only the shared review prefix on native Anthropic, leaving proxies and OpenAI unchanged", () => {
  const request = baseRequest({
    model: "claude-sonnet-4-6",
    messages: [{ role: "system", content: "Policy" }, { role: "user", content: "Material\n\nFocus", cachePrefixChars: 8 }],
  });
  const cache_control = { type: "ephemeral" };
  expect(buildLlmHttpRequest(ANTHROPIC, request).body).toMatchObject({
    system: [{ type: "text", text: "Policy", cache_control }],
    messages: [{ role: "user", content: [{ type: "text", text: "Material", cache_control }, { type: "text", text: "\n\nFocus" }] }],
  });
  for (const endpoint of [OPENDESIGN, { ...ANTHROPIC, baseUrl: "https://proxy.test/v1" }]) {
    const body = JSON.stringify(buildLlmHttpRequest(endpoint, request).body);
    expect(body).not.toContain("cache_control");
    expect(body).not.toContain("cachePrefixChars");
    expect(body).toContain("Material\\n\\nFocus");
  }
});

it("releases matching Anthropic passes at the first event and isolates different prefixes", async () => {
  const coordinate = coordinatePrefixes();
  const req = (text: string) => baseRequest({ messages: [{ role: "user", content: text, cachePrefixChars: 4 }] });
  const starts: string[] = [];
  let release!: () => void;
  const send: Parameters<typeof coordinate>[2] = async (opts, request) => {
    starts.push(request.messages[0]!.content);
    if (starts.length === 1) release = opts.onFirstEvent!;
    return new Promise((_, reject) => setTimeout(() => reject(new Error("fixture")), 30));
  };
  const call = (text: string) => coordinate({ endpoint: ANTHROPIC }, req(text), send).catch(() => null);
  const pending = [call("same-A"), call("same-B"), call("diff-C")];
  expect(starts).toEqual(["same-A", "diff-C"]);
  release();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(starts).toEqual(["same-A", "diff-C", "same-B"]);
  await Promise.all(pending);
});

describe("automatic prefix caches (DeepSeek)", () => {
  const prefix = "m".repeat(AUTOMATIC_CACHE_MIN_CHARS);
  const req = (tail: string, shared = prefix) =>
    baseRequest({ model: "deepseek-v4.1-flash-eco", messages: [{ role: "user", content: shared + tail, cachePrefixChars: shared.length }] });

  it("holds peers until the first call on a long shared prefix has ended, then lets later turns through", async () => {
    const coordinate = coordinatePrefixes();
    const started: string[] = [];
    const ends: ((result: LlmResult) => void)[] = [];
    const send: Parameters<typeof coordinate>[2] = (options, request) => {
      started.push(request.messages[0]!.content.slice(-1));
      options.onFirstEvent?.(); // a first event is not enough: the cache is written as the call ends
      return new Promise((resolve) => ends.push(resolve));
    };
    const call = (tail: string) => coordinate({ endpoint: OPENDESIGN }, req(tail), send);
    const first = call("A");
    const peers = [call("B"), call("C")];
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual(["A"]);
    ends[0]!({} as LlmResult);
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(["A", "B", "C"]);
    const later = [call("D"), call("E")];
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(started).toEqual(["A", "B", "C", "D", "E"]);
    for (const end of ends) end({} as LlmResult);
    await Promise.all([...peers, ...later]);
  });

  it("does not hold calls that share only a short prefix", async () => {
    const coordinate = coordinatePrefixes();
    let started = 0;
    const send: Parameters<typeof coordinate>[2] = async () => {
      started++;
      return {} as LlmResult;
    };
    const pending = ["A", "B"].map((tail) => coordinate({ endpoint: OPENDESIGN }, req(tail, "short"), send));
    expect(started).toBe(2);
    await Promise.all(pending);
  });
});

it("estimates the usage of a stream cut off by the deadline, which the provider still bills", async () => {
  const chunk = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "r".repeat(400) } }] })}\n\n`;
  const fetchStalled: FetchLike = async () =>
    new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(chunk)) }), { headers: { "content-type": "text/event-stream" } });
  const error = await streamLlm({ endpoint: OPENDESIGN, fetch: fetchStalled }, baseRequest({ deadlineMs: 30 })).catch((e: unknown) => e);
  expect(error).toMatchObject({ category: "timeout", usage: { cachedInputTokens: 0, outputTokens: 100, reasoningTokens: 100 } });
  expect((error as LlmError).usage!.inputTokens).toBeGreaterThan(0);
});
