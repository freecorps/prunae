import { describe, expect, it } from "vitest";
import { activeEndpoint, createsCycle, exhaustedUntil, fallbackChain, nextUsable, quotaRecoveryAt, QUOTA_EXHAUSTED_DEFAULT_MS } from "../src/llm/failover.ts";

type E = { _id: string; enabled: boolean; fallbackEndpointId?: string; exhaustedUntil?: number };
const NOW = 1_000_000;
const ep = (id: string, extra: Partial<E> = {}): E => ({ _id: id, enabled: true, ...extra });

describe("endpoint failover", () => {
  it("schedules recovery from future resets in the configured chain only", () => {
    const a = ep("a", { fallbackEndpointId: "b" });
    const b = ep("b", { fallbackEndpointId: "c", exhaustedUntil: NOW - 1 });
    const c = ep("c", { exhaustedUntil: NOW + 900_000 });
    const unrelated = ep("unrelated", { exhaustedUntil: NOW + 10 });
    expect(quotaRecoveryAt(a, [a, b, c, unrelated], NOW)).toBe(NOW + 905_000);
    expect(quotaRecoveryAt(a, [b, { ...c, enabled: false }, unrelated], NOW)).toBeUndefined();
    expect(quotaRecoveryAt({ ...a, exhaustedUntil: NOW + 90_000 }, [b, c], NOW)).toBe(NOW + 95_000);
    expect(quotaRecoveryAt(a, [b, { ...c, exhaustedUntil: NOW + 1 }], NOW)).toBe(NOW + 60_000);
  });

  it("stays on a usable endpoint and skips spent or disabled ones along the chain", () => {
    const a = ep("a", { fallbackEndpointId: "b" });
    const b = ep("b", { fallbackEndpointId: "c" });
    const c = ep("c");
    expect(activeEndpoint(a, [a, b, c], NOW)._id).toBe("a");
    const spentA = { ...a, exhaustedUntil: NOW + 1 };
    expect(activeEndpoint(spentA, [spentA, b, c], NOW)._id).toBe("b");
    const offB = { ...b, enabled: false };
    expect(activeEndpoint(spentA, [spentA, offB, c], NOW)._id).toBe("c");
    // A mark in the past no longer counts.
    expect(activeEndpoint({ ...a, exhaustedUntil: NOW }, [b, c], NOW)._id).toBe("a");
  });

  it("returns the start when the whole chain is spent, so the provider's error surfaces", () => {
    const a = ep("a", { fallbackEndpointId: "b", exhaustedUntil: NOW + 5 });
    const b = ep("b", { exhaustedUntil: NOW + 5 });
    expect(activeEndpoint(a, [a, b], NOW)._id).toBe("a");
    expect(nextUsable(a, a, [a, b], NOW)).toBeUndefined();
  });

  it("is cycle-safe and stops at a missing link", () => {
    const a = ep("a", { fallbackEndpointId: "b", exhaustedUntil: NOW + 5 });
    const b = ep("b", { fallbackEndpointId: "a", exhaustedUntil: NOW + 5 });
    expect(fallbackChain(a, [a, b]).map((e) => e._id)).toEqual(["a", "b"]);
    expect(activeEndpoint(a, [a, b], NOW)._id).toBe("a");
    expect(fallbackChain(ep("x", { fallbackEndpointId: "gone" }), []).map((e) => e._id)).toEqual(["x"]);
  });

  it("finds the next usable endpoint after the current one", () => {
    const a = ep("a", { fallbackEndpointId: "b" });
    const b = ep("b", { fallbackEndpointId: "c" });
    const c = ep("c");
    expect(nextUsable(a, a, [a, b, c], NOW)?._id).toBe("b");
    expect(nextUsable(a, b, [a, b, c], NOW)?._id).toBe("c");
    expect(nextUsable(a, c, [a, b, c], NOW)).toBeUndefined();
    // An endpoint outside the chain has no "next": never restart from the top.
    expect(nextUsable(a, ep("elsewhere"), [a, b, c], NOW)).toBeUndefined();
  });

  it("walks a chain to its end and stops once every endpoint is spent", () => {
    const a = ep("a", { fallbackEndpointId: "b" });
    const b = ep("b", { fallbackEndpointId: "a" });
    // What the completer does on each quota miss: mark the endpoint spent and ask for the next one.
    const spent = new Set<string>();
    const tried: string[] = [];
    let current: E | undefined = a;
    while (current !== undefined) {
      tried.push(current._id);
      spent.add(current._id);
      const known = [a, b].map((e) => (spent.has(e._id) ? { ...e, exhaustedUntil: Number.POSITIVE_INFINITY } : e));
      current = nextUsable(a, current, known, NOW);
    }
    expect(tried).toEqual(["a", "b"]);
  });

  it("detects self links and cycles", () => {
    const a = ep("a");
    const b = ep("b", { fallbackEndpointId: "c" });
    const c = ep("c", { fallbackEndpointId: "a" });
    expect(createsCycle("a", "a", [a, b, c])).toBe(true);
    expect(createsCycle("a", "b", [a, b, c])).toBe(true);
    expect(createsCycle("b", "a", [a, b, c])).toBe(false);
  });

  it("marks a spent endpoint until the provider's reset, else for the default", () => {
    expect(exhaustedUntil(NOW, 60_000)).toBe(NOW + 60_000);
    expect(exhaustedUntil(NOW, undefined)).toBe(NOW + QUOTA_EXHAUSTED_DEFAULT_MS);
    expect(exhaustedUntil(NOW, 0)).toBe(NOW + QUOTA_EXHAUSTED_DEFAULT_MS);
  });
});
