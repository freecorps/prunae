/**
 * An offline stand-in for the endpoint (`eval run --stub`, tests): it exercises the whole harness — staged pipeline,
 * cache, scorer, report — without a key or the network. It is an oracle, not a model: review turns report the
 * fixture's mustFind labels plus one decoy, critique grades everything `proven`, and the judge says yes when the two
 * notes share their first words. Scores from a stub run only prove the plumbing.
 */
import type { LlmRequest, LlmResult } from "../../src/llm/client.ts";
import type { EvalFixture } from "./types.ts";

function result(request: LlmRequest, partial: Pick<LlmResult, "text" | "toolCalls">): LlmResult {
  return {
    ...partial,
    reasoning: "",
    usage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 100, reasoningTokens: 0 },
    finishReason: partial.toolCalls.length ? "tool_calls" : "stop",
    hedged: false,
    winner: "primary",
    attempts: 1,
    latencyMs: 5,
    firstEventMs: 1,
    provider: "openai-compatible",
    protocol: "openai-chat",
    model: request.model,
  };
}

const lastUser = (request: LlmRequest) => [...request.messages].reverse().find((m) => m.role === "user")?.content ?? "";

export function oracleStub(fixtures: readonly EvalFixture[]): (request: LlmRequest) => Promise<LlmResult> {
  const byHead = new Map(fixtures.map((f) => [f.bundle.headSha.slice(0, 12), f]));
  return async (request) => {
    const user = lastUser(request);
    const tools = new Set((request.tools ?? []).map((t) => t.name));
    if (!request.tools?.length) {
      // The judge: same defect when Note B starts with Note A's description (the oracle copies it).
      const a = /Note A[^\n]*\n([^\n]*)/.exec(user)?.[1]?.trim() ?? "";
      const b = /Note B[^\n]*\n([^\n]*)/.exec(user)?.[1]?.trim() ?? "";
      return result(request, { text: a !== "" && b.startsWith(a) ? "yes" : "no", toolCalls: [] });
    }
    if (tools.has("submit_grades")) {
      const ids = [...user.matchAll(/<finding id="([^"]+)">/g)].map((m) => m[1]!);
      const grades = ids.map((id) => ({ id, grade: "proven", reason: "Stub grade." }));
      return result(request, { text: "", toolCalls: [{ id: "g1", name: "submit_grades", arguments: JSON.stringify({ grades }) }] });
    }
    const head = /→ head ([0-9a-f]{12})/.exec(user)?.[1];
    const fixture = head ? byHead.get(head) : undefined;
    // Only part turns (they offer lookups) report findings; side passes report none.
    const findings = fixture && tools.has("read_file")
      ? [
          ...fixture.labels
            .filter((l) => l.kind === "mustFind" && user.includes(l.path))
            .map((l) => ({ path: l.path, line: l.line, severity: "medium", category: "correctness", confidence: 0.9, title: l.description, body: `${l.description}. Stub finding.`, evidence: "stub" })),
          ...fixture.labels
            .filter((l) => user.includes(l.path))
            .slice(0, 1)
            .map((l) => ({ path: l.path, line: l.line + 40, severity: "low", category: "maintainability", confidence: 0.9, title: "Decoy note far from any label", body: "Decoy.", evidence: "stub" })),
        ]
      : [];
    return result(request, { text: "", toolCalls: [{ id: "s1", name: "submit_review", arguments: JSON.stringify({ findings, summary: "stub" }) }] });
  };
}
