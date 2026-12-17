/**
 * The eval's `complete`: a disk cache keyed by request hash in front of `streamLlm`, a global in-flight cap, retries
 * for concurrency-limit refusals (429) and transient failures (model refusals are not retried), and a per-call record
 * (stage, tokens, cost, latency) for the report.
 *
 * The key covers the endpoint identity, the repeat salt and every field that shapes the model's answer; it leaves out
 * transport timing (`deadlineMs`, `idleTimeoutMs`, `hedgeAfterMs`), so a replay hits the cache whatever the clock did.
 * Cached entries keep their original usage and latency: re-scoring a run reports the run's real cost.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { streamLlm, type FetchLike, type LlmRequest, type LlmResult } from "../../src/llm/client.ts";
import { isLlmError } from "../../src/llm/errors.ts";
import type { TokenUsage } from "../../src/llm/types.ts";
import { callCost, endpointIdentity, scrub, type EvalEndpoint } from "./endpoint.ts";

export class Semaphore {
  #free: number;
  readonly #waiters: (() => void)[] = [];
  constructor(size: number) {
    this.#free = Math.max(1, size);
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free--;
    else await new Promise<void>((resolve) => this.#waiters.push(resolve));
    try {
      return await fn();
    } finally {
      const next = this.#waiters.shift();
      if (next) next();
      else this.#free++;
    }
  }
}

/** JSON with object keys sorted, so equal requests hash equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  });
}

export function requestKey(identity: unknown, salt: string, request: LlmRequest): string {
  const { model, messages, reasoningMode, reasoningEffort, tools, toolChoice, parallelToolCalls, maxOutputTokens, temperature, extraBody } = request;
  const material = { v: 1, identity, salt, request: { model, messages, reasoningMode, reasoningEffort, tools, toolChoice, parallelToolCalls, maxOutputTokens, temperature, extraBody } };
  return createHash("sha256").update(canonicalJson(material)).digest("hex");
}

export class DiskCache<T> {
  constructor(readonly dir: string) {}
  #path(key: string) {
    return join(this.dir, key.slice(0, 2), `${key}.json`);
  }
  get(key: string): T | undefined {
    const path = this.#path(key);
    if (!existsSync(path)) return undefined;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as T;
    } catch {
      return undefined;
    }
  }
  set(key: string, value: T): void {
    const path = this.#path(key);
    mkdirSync(join(this.dir, key.slice(0, 2)), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, path);
  }
}

export interface CallRecord {
  stage: string;
  label: string;
  model: string;
  cached: boolean;
  latencyMs: number;
  usage: TokenUsage;
  usd: number;
  planCredits: number;
  /** Tool calls whose arguments are not valid JSON (the pipeline may still repair or degrade them). */
  invalidToolArgs?: number;
  /** The call ended at the output cap (`finish_reason: length`). */
  truncated?: boolean;
  error?: string;
}

/** Tool calls of a result whose raw arguments do not parse as JSON. */
export function invalidToolArgCount(result: Pick<LlmResult, "toolCalls">): number {
  let bad = 0;
  for (const call of result.toolCalls) {
    try {
      JSON.parse(call.arguments || "{}");
    } catch {
      bad++;
    }
  }
  return bad;
}

const shape = (result: LlmResult) => {
  const invalid = invalidToolArgCount(result);
  return { ...(invalid ? { invalidToolArgs: invalid } : {}), ...(result.finishReason === "length" ? { truncated: true } : {}) };
};

export interface CompleterOptions {
  endpoint: EvalEndpoint;
  cache: DiskCache<LlmResult> | null;
  /** Fail on a cache miss instead of calling the endpoint. */
  cacheOnly?: boolean;
  /** Distinguishes repeats: repeat 0 uses "", repeat k uses `r<k>`. */
  salt: string;
  semaphore: Semaphore;
  /** Transport override (tests). */
  fetch?: FetchLike;
  /** Replaces the endpoint entirely (tests, smoke runs). */
  stub?: (request: LlmRequest) => Promise<LlmResult>;
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Stop spending on one fixture past these caps (the call throws). */
  maxCalls?: number;
  maxUsd?: number;
}

const ZERO: TokenUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };

export class BudgetExhaustedError extends Error {
  override name = "BudgetExhaustedError";
}

/** `--cache-only` asked for a request that was never recorded. */
export class CacheMissError extends Error {
  override name = "CacheMissError";
}

/** One fixture's completer. `calls` grows as the pipeline runs. */
export function createCompleter(options: CompleterOptions) {
  const calls: CallRecord[] = [];
  const identity = endpointIdentity(options.endpoint);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxAttempts = options.maxAttempts ?? 4;
  let spent = 0;
  let live = 0;

  const send = async (request: LlmRequest): Promise<LlmResult> => {
    if (options.stub) return options.stub(request);
    for (let attempt = 1; ; attempt++) {
      try {
        return await options.semaphore.run(() => streamLlm({ endpoint: options.endpoint.config, ...(options.fetch ? { fetch: options.fetch } : {}) }, request));
      } catch (error) {
        const retry = isLlmError(error) && (error.category === "concurrency_limit" || error.category === "transient") && attempt < maxAttempts;
        if (!retry) throw error;
        await sleep(Math.min(60_000, error.retryAfterMs ?? 1_000 * 2 ** attempt + Math.floor(Math.random() * 500)));
      }
    }
  };

  const complete = async (request: LlmRequest, meta?: { stage?: string; label?: string }): Promise<LlmResult> => {
    const stage = meta?.stage ?? "judge";
    const label = meta?.label ?? stage;
    // Hedging would start a second paid attempt outside the counters (the Quality Lab drops it too).
    const bounded: LlmRequest = { ...request };
    delete bounded.hedgeAfterMs;
    const key = requestKey(identity, options.salt, bounded);
    const hit = options.cache?.get(key);
    if (hit) {
      const cost = callCost(options.endpoint.config.provider, hit.model ?? request.model, hit.usage);
      calls.push({ stage, label, model: request.model, cached: true, latencyMs: hit.latencyMs, usage: hit.usage, ...cost, ...shape(hit) });
      spent += cost.usd;
      return hit;
    }
    if (options.cacheOnly) throw new CacheMissError(`cache miss in --cache-only mode (${stage})`);
    if ((options.maxCalls !== undefined && live >= options.maxCalls) || (options.maxUsd !== undefined && spent >= options.maxUsd)) {
      throw new BudgetExhaustedError(`fixture budget exhausted after ${live} live calls / $${spent.toFixed(4)}`);
    }
    live++;
    const started = Date.now();
    try {
      const result = await send(bounded);
      const cost = callCost(options.endpoint.config.provider, result.model ?? request.model, result.usage);
      spent += cost.usd;
      calls.push({ stage, label, model: request.model, cached: false, latencyMs: result.latencyMs, usage: result.usage, ...cost, ...shape(result) });
      options.cache?.set(key, result);
      return result;
    } catch (error) {
      const message = scrub(error instanceof Error ? `${error.name}: ${error.message}` : String(error), options.endpoint).slice(0, 300);
      calls.push({ stage, label, model: request.model, cached: false, latencyMs: Date.now() - started, usage: ZERO, usd: 0, planCredits: 0, error: message });
      throw error;
    }
  };

  return { complete, calls };
}
