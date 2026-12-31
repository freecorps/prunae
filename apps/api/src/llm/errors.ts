/**
 * Typed LLM errors and HTTP / in-stream error classification.
 *
 * The one rule that matters most: a provider saying "you are over your concurrency allowance" is a
 * `concurrency_limit`, whatever status code it arrives with. OpenDesign Cloud reports it as
 * `400 tier_limit_exceeded`; treating that as a schema or format error would make the pipeline degrade or drop work
 * that only needed to wait for a slot.
 *
 * The other way round, a plan whose quota (credits, a 5-hour or weekly allowance) has run out is a `quota_exhausted`:
 * waiting a few seconds never helps, so it fails at once and the caller may move to a fallback endpoint.
 */

import { redactBearer } from "@freecorps/prunae-core";
import type { TokenUsage } from "./types.ts";

export type LlmErrorCategory =
  | "concurrency_limit"
  | "quota_exhausted"
  | "timeout"
  | "parse_error"
  | "auth_error"
  | "transient"
  | "bad_request";

export interface LlmErrorOptions {
  status?: number;
  retryAfterMs?: number;
  /** Provider error type / code, e.g. `tier_limit_exceeded` or `overloaded_error`. */
  code?: string;
  cause?: unknown;
}

export class LlmError extends Error {
  override name = "LlmError";
  readonly category: LlmErrorCategory;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly code?: string;
  /**
   * Estimated usage of a call that failed after its stream had started: the provider bills those tokens but its usage
   * report comes last, so it never arrived. Counted from the text sent and received; unset when nothing was streamed.
   */
  usage?: TokenUsage;
  /** Time spent waiting for an endpoint slot, set by the slot governor when a call ends in an error. */
  queuedMs?: number;

  constructor(category: LlmErrorCategory, message: string, options: LlmErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.category = category;
    if (options.status !== undefined) this.status = options.status;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.code !== undefined) this.code = options.code;
  }

  /** Whether retrying the same request later can succeed. */
  get retryable(): boolean {
    return this.category === "concurrency_limit" || this.category === "timeout" || this.category === "transient";
  }
}

export function isLlmError(error: unknown): error is LlmError {
  return error instanceof LlmError;
}

/**
 * In-call refusal retries: a `concurrency_limit` refusal means nothing ran, so waiting for a slot is always safe.
 * The plan's limit is shared with other clients of the same key (other reviews, chat, other bots), so a burst of
 * parallel calls routinely meets a few refusals; dropping work on the first one loses verdicts and drafts.
 */
export const IN_CALL_REFUSAL_RETRIES = 6;

/**
 * Wait before the `attempt`-th refusal retry (1-based): the provider's reported reset plus up to 20% jitter when it
 * gave one, else a jittered exponential backoff (about 1 s, 2 s, 4 s …), so a burst of refused calls does not return
 * in lockstep. Never more than 30 s (reset) or 8 s (backoff).
 */
export function refusalBackoffMs(attempt: number, retryAfterMs?: number, random: () => number = Math.random): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.round(Math.min(30_000, retryAfterMs * (1 + 0.2 * random())));
  }
  const base = Math.min(8_000, 1_000 * 2 ** Math.max(0, attempt - 1));
  return Math.round(Math.min(8_000, base * (0.5 + random())));
}

/** Matches provider messages that mean "too many requests in flight for your plan". */
const CONCURRENCY_PATTERN =
  /tier_limit_exceeded|concurrency[ _-]?limit|too many concurrent|max(?:imum)? concurrent|concurrent request(?:s)? limit/i;

/**
 * Matches provider messages that mean "the plan's quota or credits are used up". Kept in one place so it can grow as
 * providers' real wording is observed. Concurrency signals (`tier_limit_exceeded`) are checked separately and never
 * read as quota.
 */
export const QUOTA_PATTERN =
  /insufficient[_ ]?quota|quota[_ ]?(?:exceeded|exhausted|reached|used up)|usage[_ ]limit|out of credits|insufficient[_ ](?:credits?|balance|funds)|credits? (?:exhausted|exceeded|depleted|used up)|plan (?:limit|quota) (?:reached|exceeded)|exceeded your (?:current )?(?:quota|plan)|billing[_ ](?:hard[_ ])?limit|billing (?:is )?(?:not active|inactive|required)/i;

/**
 * The explicit quota phrases. A `429` (or an in-stream rate-limit error) is read as a spent quota only on one of these:
 * broader wording such as "usage limit" is just as likely a per-minute rate limit, which is waited out.
 */
export const STRICT_QUOTA_PATTERN =
  /insufficient[_ ]?quota|quota[_ ]?(?:exceeded|exhausted|used up)|out of credits|credits? (?:exhausted|depleted|used up)|exceeded your (?:current )?quota/i;

const MAX_MESSAGE_CHARS = 500;

/** Strips anything that looks like a credential before a provider body ends up in an error message or trace. */
export function redactSecrets(text: string): string {
  return redactBearer(text, "[redacted]")
    .replace(/\b(sk|rk|pk)-[A-Za-z0-9_-]{8,}/g, "$1-[redacted]")
    .replace(/("(?:api[_-]?key|authorization|x-api-key|token)"[ \t]*:[ \t]*")[^"\r\n]*(")/gi, "$1[redacted]$2");
}

interface ErrorDetail {
  message?: string;
  type?: string;
  code?: string;
  status?: number;
  json?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Pulls `{ message, type, code }` out of the usual OpenAI / Anthropic / gateway error envelopes. */
function extractErrorDetail(payload: unknown): ErrorDetail {
  const root = asRecord(payload);
  if (!root) return typeof payload === "string" ? { message: payload } : {};
  const inner = asRecord(root.error) ?? root;
  const detail: ErrorDetail = { json: payload };
  const message = inner.message ?? root.message ?? (typeof root.error === "string" ? root.error : undefined);
  if (typeof message === "string") detail.message = message;
  if (typeof inner.type === "string") detail.type = inner.type;
  const code = inner.code ?? root.code;
  if (typeof code === "string") detail.code = code;
  if (typeof code === "number") detail.status = code;
  const status = inner.status ?? root.status;
  if (typeof status === "number") detail.status = status;
  return detail;
}

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
}

/** Parses Go-style durations (`1m30s`, `250ms`, `6s`) or a bare number of seconds. */
function parseDurationMs(raw: string): number | undefined {
  const value = raw.trim();
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  let total = 0;
  let matched = false;
  for (const m of value.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    const n = Number(m[1]);
    const unit = m[2];
    total += unit === "ms" ? n : unit === "s" ? n * 1000 : unit === "m" ? n * 60_000 : n * 3_600_000;
  }
  return matched ? total : undefined;
}

/** Interprets a reset value that may be epoch seconds, epoch ms, an ISO / HTTP date, or a delta in seconds. */
function parseResetValue(value: unknown, now: number, deltaUnitMs: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e12) return value - now; // epoch milliseconds
    if (value > 1e9) return value * 1000 - now; // epoch seconds
    return value * deltaUnitMs;
  }
  if (typeof value !== "string" || value.trim() === "") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return parseResetValue(Number(value), now, deltaUnitMs);
  const duration = parseDurationMs(value);
  if (duration !== undefined && /^[\d.hms]+$/.test(value.trim())) return duration;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : date - now;
}

const BODY_MS_KEYS = ["retry_after_ms", "retryAfterMs", "reset_after_ms", "resetAfterMs"];
const BODY_SECONDS_KEYS = ["retry_after", "retryAfter", "reset_in_seconds", "reset_after", "resetAfter", "retry_in"];
const BODY_AT_KEYS = ["reset_at", "resets_at", "resetAt", "resetsAt", "reset_time", "resetTime", "reset"];

function findBodyReset(payload: unknown, now: number, depth = 0): number | undefined {
  const record = asRecord(payload);
  if (!record || depth > 3) return undefined;
  for (const key of BODY_MS_KEYS) {
    const v = parseResetValue(record[key], now, 1);
    if (v !== undefined) return v;
  }
  for (const key of BODY_SECONDS_KEYS) {
    const v = parseResetValue(record[key], now, 1000);
    if (v !== undefined) return v;
  }
  for (const key of BODY_AT_KEYS) {
    const v = parseResetValue(record[key], now, 1000);
    if (v !== undefined) return v;
  }
  for (const nested of ["error", "details", "metadata", "data"]) {
    const v = findBodyReset(record[nested], now, depth + 1);
    if (v !== undefined) return v;
  }
  return undefined;
}

/**
 * Works out how long to wait before retrying, from (in order) standard headers, provider rate-limit reset headers,
 * reset fields in a JSON body, or a "try again in 12s" phrase in the message.
 */
export function parseRetryAfterMs(
  headers: Headers | undefined,
  bodyText: string,
  now: number = Date.now(),
): number | undefined {
  const clamp = (ms: number | undefined) => (ms === undefined || !Number.isFinite(ms) ? undefined : Math.max(0, Math.round(ms)));

  if (headers) {
    const ms = headers.get("retry-after-ms");
    if (ms && /^\d+(?:\.\d+)?$/.test(ms.trim())) return clamp(Number(ms));
    const retryAfter = headers.get("retry-after");
    if (retryAfter) {
      const v = parseResetValue(retryAfter, now, 1000);
      if (v !== undefined) return clamp(v);
    }
    for (const name of [
      "x-ratelimit-reset-requests",
      "x-ratelimit-reset",
      "x-concurrency-reset",
      "anthropic-ratelimit-requests-reset",
      "anthropic-ratelimit-tokens-reset",
    ]) {
      const raw = headers.get(name);
      if (!raw) continue;
      const v = parseResetValue(raw, now, 1000);
      if (v !== undefined) return clamp(v);
    }
  }

  const json = tryParseJson(bodyText);
  const fromBody = findBodyReset(json, now);
  if (fromBody !== undefined) return clamp(fromBody);

  const phrase = /(?:try again|retry|reset[s]?)\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)\b/i.exec(
    bodyText,
  );
  if (phrase) {
    const n = Number(phrase[1]);
    const unit = (phrase[2] ?? "s").toLowerCase();
    const factor = unit.startsWith("ms") || unit.startsWith("milli") ? 1 : unit.startsWith("m") ? 60_000 : 1000;
    return clamp(n * factor);
  }
  return undefined;
}

/**
 * A quota signal that is not also a concurrency signal. Deliberate: OpenDesign's `tier_limit_exceeded` body must stay a
 * concurrency refusal that waits for a slot, whatever else it mentions.
 */
function isQuotaSignal(detail: ErrorDetail, raw: string, pattern: RegExp = QUOTA_PATTERN): boolean {
  if (isConcurrencySignal(detail, raw)) return false;
  return (
    pattern.test(raw) ||
    (detail.code !== undefined && pattern.test(detail.code)) ||
    (detail.type !== undefined && pattern.test(detail.type))
  );
}

function isConcurrencySignal(detail: ErrorDetail, raw: string): boolean {
  return (
    CONCURRENCY_PATTERN.test(raw) ||
    (detail.code !== undefined && CONCURRENCY_PATTERN.test(detail.code)) ||
    (detail.type !== undefined && CONCURRENCY_PATTERN.test(detail.type))
  );
}

/** Classifies a non-2xx HTTP response. */
export function classifyHttpError(
  status: number,
  bodyText: string,
  headers?: Headers,
  now: number = Date.now(),
): LlmError {
  const json = tryParseJson(bodyText);
  const detail = json === undefined ? { message: bodyText } : extractErrorDetail(json);
  const summary = redactSecrets(truncate(detail.message ?? bodyText ?? "")).trim();
  const message = `LLM request failed with HTTP ${status}${summary ? `: ${summary}` : ""}`;
  const code = detail.code ?? detail.type;
  const base: LlmErrorOptions = { status, ...(code === undefined ? {} : { code }) };

  // Credentials first: a 401/403 is an auth problem even when its message mentions billing.
  if (status === 401 || status === 403) return new LlmError("auth_error", message, base);
  // Quota before concurrency: a spent plan often answers 429 too, and waiting for a slot would never end. A 429 needs
  // an explicit quota phrase; a 402 always is one.
  if (status === 402 || isQuotaSignal(detail, bodyText, status === 429 ? STRICT_QUOTA_PATTERN : QUOTA_PATTERN)) {
    const retryAfterMs = parseRetryAfterMs(headers, bodyText, now);
    return new LlmError("quota_exhausted", message, { ...base, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  }
  // Concurrency next: OpenDesign Cloud sends `400 tier_limit_exceeded`, which must never read as a bad request.
  if (status === 429 || isConcurrencySignal(detail, bodyText)) {
    const retryAfterMs = parseRetryAfterMs(headers, bodyText, now);
    return new LlmError("concurrency_limit", message, {
      ...base,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  if (status === 408 || status === 504 || status === 522 || status === 524) {
    return new LlmError("timeout", message, base);
  }
  if (status >= 500 || status === 409 || status === 425) {
    const retryAfterMs = parseRetryAfterMs(headers, bodyText, now);
    return new LlmError("transient", message, { ...base, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  }
  return new LlmError("bad_request", message, base);
}

/** Classifies an error object delivered inside a 200 stream (OpenAI `{"error":…}` chunks, Anthropic `event: error`). */
export function classifyStreamError(payload: unknown, now: number = Date.now()): LlmError {
  const detail = extractErrorDetail(payload);
  const raw = JSON.stringify(payload ?? null);
  if (detail.status !== undefined && detail.status >= 400) return classifyHttpError(detail.status, raw, undefined, now);

  const summary = redactSecrets(truncate(detail.message ?? raw));
  const message = `LLM stream reported an error: ${summary}`;
  const code = detail.code ?? detail.type;
  const base: LlmErrorOptions = code === undefined ? {} : { code };
  const type = (detail.type ?? detail.code ?? "").toLowerCase();

  const rateLimited = type === "rate_limit_error" || type === "rate_limit_exceeded";
  if (isQuotaSignal(detail, raw, rateLimited ? STRICT_QUOTA_PATTERN : QUOTA_PATTERN)) {
    const retryAfterMs = parseRetryAfterMs(undefined, raw, now);
    return new LlmError("quota_exhausted", message, { ...base, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
  }
  if (rateLimited || isConcurrencySignal(detail, raw)) {
    const retryAfterMs = parseRetryAfterMs(undefined, raw, now);
    return new LlmError("concurrency_limit", message, {
      ...base,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
  }
  if (type === "authentication_error" || type === "permission_error" || type === "invalid_api_key") {
    return new LlmError("auth_error", message, base);
  }
  if (type === "invalid_request_error" || type === "not_found_error" || type === "request_too_large") {
    return new LlmError("bad_request", message, base);
  }
  if (type.includes("timeout")) return new LlmError("timeout", message, base);
  return new LlmError("transient", message, base);
}

export function timeoutError(deadlineMs: number): LlmError {
  return new LlmError("timeout", `LLM call exceeded its ${deadlineMs}ms deadline`, { code: "deadline_exceeded" });
}

export function parseError(message: string, cause?: unknown): LlmError {
  return new LlmError("parse_error", message, cause === undefined ? {} : { cause });
}
