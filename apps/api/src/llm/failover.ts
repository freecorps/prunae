/**
 * Endpoint failover when a plan's quota runs out.
 *
 * An endpoint may name a `fallbackEndpointId`. While an endpoint is disabled or marked `exhaustedUntil` a time still
 * in the future, calls move along that chain to the first usable endpoint. Pure: callers pass the endpoint rows.
 */

/** How long an endpoint counts as spent when the provider gave no reset time. */
export const QUOTA_EXHAUSTED_DEFAULT_MS = 30 * 60 * 1000;

export interface FailoverEndpoint<Id extends string = string> {
  _id: Id;
  enabled: boolean;
  fallbackEndpointId?: Id;
  exhaustedUntil?: number;
}

/** Whether calls may go to this endpoint now. */
export function isUsable(endpoint: Pick<FailoverEndpoint, "enabled" | "exhaustedUntil">, now: number): boolean {
  return endpoint.enabled && (endpoint.exhaustedUntil === undefined || endpoint.exhaustedUntil <= now);
}

/** The chain from `start` through `fallbackEndpointId` links, `start` included, stopping at a missing link or a cycle. */
export function fallbackChain<E extends FailoverEndpoint>(start: E, endpoints: readonly E[]): E[] {
  const chain: E[] = [start];
  const seen = new Set<string>([start._id]);
  let current = start;
  while (current.fallbackEndpointId !== undefined && !seen.has(current.fallbackEndpointId)) {
    const next = endpoints.find((e) => e._id === current.fallbackEndpointId);
    if (next === undefined) break;
    chain.push(next);
    seen.add(next._id);
    current = next;
  }
  return chain;
}

/**
 * The endpoint calls should use now: `start` when usable, else the first usable endpoint after it in its fallback
 * chain. When none is usable, `start`, so the provider's own error surfaces instead of a silent skip.
 */
export function activeEndpoint<E extends FailoverEndpoint>(start: E, endpoints: readonly E[], now: number): E {
  return fallbackChain(start, endpoints).find((e) => isUsable(e, now)) ?? start;
}

/** Only the first attempt may surface the original provider's error when the entire chain is spent. */
export function endpointForAttempt<E extends FailoverEndpoint>(
  start: E, endpoints: readonly E[], now: number, tried?: readonly string[],
): E | null {
  if (!tried?.length) return activeEndpoint(start, endpoints, now);
  const attempted = new Set(tried);
  return fallbackChain(start, endpoints).find(e => !attempted.has(e._id) && isUsable(e, now)) ?? null;
}

/**
 * The next usable endpoint after `current` in `start`'s chain, or `undefined` when the chain has no other (or
 * `current` is not in it).
 */
export function nextUsable<E extends FailoverEndpoint>(start: E, current: E, endpoints: readonly E[], now: number): E | undefined {
  const chain = fallbackChain(start, endpoints);
  const at = chain.findIndex((e) => e._id === current._id);
  if (at === -1) return undefined;
  return chain.slice(at + 1).find((e) => isUsable(e, now));
}

/** When a spent endpoint becomes usable again: the provider's reset when given, else the default. */
export function exhaustedUntil(now: number, retryAfterMs: number | undefined): number {
  return now + (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : QUOTA_EXHAUSTED_DEFAULT_MS);
}

/** Schedule one recovery after a known reset. An unmarked route has no reset to contribute. */
export function quotaRecoveryAt(start: FailoverEndpoint, endpoints: readonly FailoverEndpoint[], now: number): number | undefined {
  let first = Infinity;
  for (const endpoint of fallbackChain(start, endpoints)) {
    const reset = endpoint.exhaustedUntil;
    if (endpoint.enabled && reset !== undefined && reset > now && reset < first) first = reset;
  }
  return Number.isFinite(first) ? Math.max(now + 60_000, first + 5_000) : undefined;
}

/** Whether pointing `id` at `fallbackId` would close a loop (or points at itself). */
export function createsCycle<E extends FailoverEndpoint>(id: string, fallbackId: string, endpoints: readonly E[]): boolean {
  if (id === fallbackId) return true;
  const target = endpoints.find((e) => e._id === fallbackId);
  if (target === undefined) return false;
  return fallbackChain(target, endpoints).some((e) => e._id === id);
}
