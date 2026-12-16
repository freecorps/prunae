import { describe, expect, it } from "vitest";
import { BudgetTracker, planReviewBudget, resolveBudgetSettings } from "../src/review/budget.ts";
import { runCritique, type CritiqueItem } from "../src/review/critique.ts";
import type { CompleteFn } from "../src/review/runner.ts";

const pr = { owner: "acme", repo: "shop", number: 7, title: "Fix totals", author: "dev", description: "", headSha: "h".repeat(40), baseSha: "b".repeat(40) };

const items: CritiqueItem[] = ["a", "b"].map((id) => ({
  draft: { id, path: "src/total.ts", line: 3, severity: "medium", category: "correctness", confidence: 0.8, title: `Finding ${id}`, body: "The total skips tax." },
  material: { hunk: "", surrounding: "", lookups: "" },
}));

function answering(...args: string[]): CompleteFn {
  return async () => ({
    text: "",
    reasoning: "",
    toolCalls: args.map((a, i) => ({ id: `call_${i}`, name: "submit_grades", arguments: a })),
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    finishReason: "tool_calls",
    hedged: false,
    winner: "primary",
    attempts: 1,
    latencyMs: 1,
    firstEventMs: 1,
    provider: "openai",
    protocol: "openai-chat",
  }) as Awaited<ReturnType<CompleteFn>>;
}

const critique = (complete: CompleteFn) =>
  runCritique(pr, items, { complete, budget: new BudgetTracker(planReviewBudget(Date.now(), resolveBudgetSettings())), model: "m" });

describe("critique batch diagnostics", () => {
  it("reports why every submission was rejected", async () => {
    const outcome = await critique(answering("{not json", JSON.stringify({ verdicts: [] })));
    expect(outcome.batches[0]).toMatchObject({ status: "unparseable", ungradedIds: ["a", "b"] });
    expect(outcome.batches[0]?.error).toMatch(/submit_grades arguments are not valid JSON/);
    expect(outcome.batches[0]?.warnings).toEqual(["submit_grades has no `grades` array"]);
  });

  it("keeps usable grades and records the malformed submission", async () => {
    const outcome = await critique(answering(JSON.stringify({ grades: [{ id: "F1", grade: "proven", reason: "line 3" }] }), "{not json"));
    expect(outcome.batches[0]).toMatchObject({ status: "graded", ungradedIds: ["b"] });
    expect(outcome.grades.a?.grade).toBe("proven");
    expect(outcome.batches[0]?.warnings.some((w) => /not valid JSON/.test(w))).toBe(true);
  });
});
