import { describe, expect, it } from "vitest";
import { GitHubClient } from "../src/github/client.ts";
import { guardOutbound, UNREADABLE_ANSWER } from "../src/github/outbound.ts";
import { LlmError, type LlmRequest } from "../src/llm/index.ts";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { BudgetTracker, planReviewBudget, resolveBudgetSettings } from "../src/review/budget.ts";
import { runVerification, type VerifyItem } from "../src/review/critique.ts";
import { diagnosticNotes, planPublication } from "../src/review/publish.ts";
import { mergePassDrafts, runReviewPart, runSidePass, type CompleteFn, type LlmCallMeta, type PartRunInput } from "../src/review/runner.ts";
import type { DraftFinding } from "../src/review/types.ts";
import { neutralSummary, priorRoundGaps, stageFallbacks } from "../src/review/summary.ts";
import type { ReviewDiagnostics } from "../src/review/trace.ts";

// ---------------------------------------------------------------------------------------------------------------
// Scripted completions (the shapes DeepSeek produced in production), keyed by call label.
// ---------------------------------------------------------------------------------------------------------------

type Result = Awaited<ReturnType<CompleteFn>>;

function reply(partial: Partial<Result>): Result {
  return {
    text: "",
    reasoning: "",
    toolCalls: [],
    usage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    finishReason: "stop",
    hedged: false,
    winner: "primary",
    attempts: 1,
    latencyMs: 1,
    firstEventMs: 1,
    provider: "opendesign",
    protocol: "openai-chat",
    ...partial,
  } as Result;
}

const tool = (name: string, args: unknown): Result =>
  reply({ toolCalls: [{ id: "call_0", name, arguments: typeof args === "string" ? args : JSON.stringify(args) }], finishReason: "tool_calls" });

/** Thought until the output cap and never answered (finish_reason "length", no content, no tool call). */
const thoughtUntilCap = () => reply({ reasoning: "Where is the injected bug? Let me check every hunk again.", finishReason: "length" });

function scripted(handler: (meta: LlmCallMeta, request: LlmRequest) => Result | Promise<Result>) {
  const seen: { label: string; request: LlmRequest }[] = [];
  const complete: CompleteFn = async (request, meta) => {
    seen.push({ label: meta.label, request });
    return handler(meta, request);
  };
  return { complete, seen, labels: () => seen.map((s) => s.label), call: (label: string) => seen.find((s) => s.label === label)?.request };
}

const budget = () => new BudgetTracker(planReviewBudget(Date.now(), resolveBudgetSettings()));
const models = { review: "deepseek-v4.1-flash", degraded: "deepseek-v4.1-flash-eco" };

const pr = { owner: "acme", repo: "shop", number: 7, title: "Fix totals", author: "dev", description: "", headSha: "h".repeat(40), baseSha: "b".repeat(40) };

const part: PartRunInput = {
  pr,
  partIndex: 0,
  totalParts: 1,
  files: ["src/total.ts"],
  diff: "src/total.ts\n   3    3   export function total(amount: number) {\n   4      -   return amount;\n        4 +   return amount + tax(amount);",
  context: "",
  allowedPaths: new Set(["src/total.ts"]),
};

/** One generation pass with one lookup round: the answer-shape scenarios below are about a single call. */
const ONE_PASS = { concernPasses: ["logic"] as const, maxAutoPasses: 1, passBudget: 1, lookupRounds: 1, samples: 1, intentPass: false, fixRegressionPass: false };

const partDeps = (complete: CompleteFn) => ({
  complete,
  budget: budget(),
  models,
  generation: { ...ONE_PASS, concernPasses: [...ONE_PASS.concernPasses] },
  lookups: async () => {
    throw new Error("no lookups in these scenarios");
  },
});

const FINDING = {
  path: "src/total.ts",
  line: 4,
  severity: "high",
  category: "correctness",
  confidence: 0.9,
  title: "Tax is added without rounding",
  body: "tax() returns fractional cents.",
  evidence: "return amount + tax(amount);",
};

// ---------------------------------------------------------------------------------------------------------------

describe("review parts read every answer shape and fall back once", () => {
  it("reasoning that hit the output cap degrades straight to one non-thinking call, with no repair", async () => {
    const llm = scripted((meta) => (meta.label === "part-0/logic/turn1" ? thoughtUntilCap() : tool("submit_review", { findings: [FINDING], summary: "Adds tax." })));
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/logic/turn1", "part-0/degraded"]);
    expect(outcome).toMatchObject({ status: "degraded", path: "degraded", fallbackCode: "length" });
    expect(outcome.fallbackReason).toMatch(/^logic\/turn1_length: the output cap/);
    expect(outcome.findings).toHaveLength(1);
    expect(llm.call("part-0/degraded")).toMatchObject({ reasoningMode: "none", toolChoice: { name: "submit_review" }, model: "deepseek-v4.1-flash-eco" });
  });

  it("reads a JSON answer in the text as a one-turn submission", async () => {
    const llm = scripted(() => reply({ text: `Review done.\n\`\`\`json\n${JSON.stringify({ findings: [FINDING], summary: "Adds tax." })}\n\`\`\`\nThanks.` }));
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/logic/turn1"]);
    expect(outcome).toMatchObject({ status: "completed", path: "one_turn", recoveredBy: "text_json" });
    expect(outcome.findings[0]?.title).toBe(FINDING.title);
    expect(outcome.warnings).toContain("logic: submission recovered from text json");
  });

  it("converts a prose answer with one cheap repair call", async () => {
    const llm = scripted((meta) =>
      meta.label === "part-0/logic/turn1"
        ? reply({ text: "The change adds tax but never rounds it, see line 4 of src/total.ts (high severity)." })
        : tool("submit_review", { findings: [FINDING], summary: "Adds tax." }),
    );
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/logic/turn1", "part-0/logic/turn1/repair"]);
    expect(llm.call("part-0/logic/turn1/repair")).toMatchObject({ reasoningMode: "none", toolChoice: { name: "submit_review" }, model: models.degraded });
    expect(outcome).toMatchObject({ status: "completed", path: "one_turn", recoveredBy: "repair" });
    expect(outcome.findings).toHaveLength(1);
  });

  it("degrades when the repair finds no conclusion in the answer", async () => {
    const llm = scripted((meta) =>
      meta.label === "part-0/logic/turn1"
        ? reply({ text: "First I will read the callers of tax(), then decide." })
        : meta.label === "part-0/logic/turn1/repair"
          ? tool("submit_review", { findings: [], inconclusive: true })
          : tool("submit_review", { findings: [], summary: "Adds tax." }),
    );
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/logic/turn1", "part-0/logic/turn1/repair", "part-0/degraded"]);
    expect(outcome).toMatchObject({ status: "degraded", fallbackCode: "inconclusive" });
  });

  it("repairs invalid JSON arguments (unescaped quotes in evidence) without another call", async () => {
    const broken = `{"findings":[{"path":"src/total.ts","line":4,"severity":"high","category":"correctness","confidence":0.9,"title":"Label is "Total"","body":"Prints "Total" twice.","evidence":"label("Total");"}],"summary":"Adds tax."}`;
    const llm = scripted(() => tool("submit_review", broken));
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/logic/turn1"]);
    expect(outcome).toMatchObject({ status: "completed", recoveredBy: "json_repair" });
    expect(outcome.findings[0]).toMatchObject({ title: 'Label is "Total"', evidence: 'label("Total");' });
  });

  it("keeps the complete findings of a submission cut off by the cap, and counts the part as degraded", async () => {
    const whole = JSON.stringify({ findings: [FINDING, { ...FINDING, line: 3, title: "Second" }] });
    const cut = whole.slice(0, whole.indexOf("Second") - 4);
    const llm = scripted(() => reply({ toolCalls: [{ id: "call_0", name: "submit_review", arguments: cut }], finishReason: "length" }));
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(outcome).toMatchObject({ status: "degraded", path: "one_turn", degraded: true, fallbackCode: "length" });
    expect(outcome.findings.map((f) => f.title)).toEqual([FINDING.title]);
    expect(outcome.warnings.some((w) => /cut off by the output cap/.test(w))).toBe(true);
  });
});

describe("generation turns wait for a plan slot", () => {
  const refusal = (retryAfterMs?: number) =>
    new LlmError("concurrency_limit", "LLM request failed with HTTP 400: [code=tier_limit_exceeded] Plan concurrency limit exceeded (20).", {
      status: 400,
      code: "tier_limit_exceeded",
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });

  it("retries a refused turn after a backoff and reads the answer", async () => {
    let refused = 0;
    const llm = scripted(() => {
      if (refused < 2) {
        refused += 1;
        throw refusal();
      }
      return tool("submit_review", { findings: [FINDING], summary: "Adds tax." });
    });
    const waits: number[] = [];
    const outcome = await runReviewPart(part, { ...partDeps(llm.complete), sleep: async (ms: number) => void waits.push(ms), maxRefusalRetries: 3 });
    expect(llm.labels()).toEqual(["part-0/logic/turn1", "part-0/logic/turn1", "part-0/logic/turn1"]);
    expect(waits).toHaveLength(2);
    expect(outcome).toMatchObject({ status: "completed", findings: [expect.objectContaining({ title: FINDING.title })] });
    expect(outcome.calls[0]).toMatchObject({ ok: true, attempts: 3 });
  });

  it("does not wait past the turn's deadline: the pass fails and the part degrades", async () => {
    const llm = scripted((meta) => {
      if (meta.label === "part-0/logic/turn1") throw refusal(120_000);
      return tool("submit_review", { findings: [FINDING] });
    });
    const waits: number[] = [];
    const short = new BudgetTracker(planReviewBudget(Date.now(), resolveBudgetSettings({ timeBudgetSeconds: 60 })));
    const outcome = await runReviewPart(part, { ...partDeps(llm.complete), budget: short, sleep: async (ms: number) => void waits.push(ms) });
    expect(waits).toEqual([]);
    expect(llm.labels().filter((l) => l === "part-0/logic/turn1")).toHaveLength(1);
    expect(outcome.calls[0]).toMatchObject({ ok: false, errorCategory: "concurrency_limit", attempts: 1 });
    expect(outcome).toMatchObject({ status: "degraded", path: "degraded" });
  });
});

describe("generation passes of a part", () => {
  const lookupRound = (calls: readonly { id: string; name: string; arguments: string }[]) => ({
    results: calls.map((c) => ({
      toolCallId: c.id,
      name: c.name,
      content: `contents for ${c.arguments}`,
      isError: false,
      evidence: { toolCallId: c.id, tool: c.name, args: {}, ok: true, files: [], matches: 0, scannedFiles: 0, truncated: false, tokens: 1, durationMs: 1 },
    })),
    totalTokens: 1,
    durationMs: 1,
  });
  const passes = (over: Record<string, unknown>) => ({ ...ONE_PASS, ...over });

  it("runs each pass with its own checklist in parallel and merges their drafts, folding duplicates", async () => {
    const llm = scripted((meta) => {
      if (meta.label === "part-0/logic/turn1") return tool("submit_review", { findings: [FINDING], summary: "Adds tax." });
      if (meta.label === "part-0/edges/turn1") return tool("submit_review", { findings: [{ ...FINDING, confidence: 0.6 }, { ...FINDING, line: 3, title: "Negative amounts produce negative tax" }] });
      return tool("submit_review", { findings: [] });
    });
    const outcome = await runReviewPart(part, { ...partDeps(llm.complete), generation: passes({ concernPasses: ["logic", "edges", "state"] }) });
    expect(llm.labels().sort()).toEqual(["part-0/edges/turn1", "part-0/logic/turn1", "part-0/state/turn1"]);
    const edges = llm.call("part-0/edges/turn1")!;
    expect(String(edges.messages[1]?.content)).toContain("Focus of this call — edges");
    expect(edges.messages[0]?.content).toBe(llm.call("part-0/logic/turn1")!.messages[0]?.content);
    expect(outcome).toMatchObject({ status: "completed", path: "one_turn", summary: "Adds tax." });
    expect(outcome.findings.map((f) => [f.title, f.pass])).toEqual([
      [FINDING.title, "logic"],
      ["Negative amounts produce negative tax", "edges"],
    ]);
    expect(outcome.passes?.map((p) => [p.pass, p.ok, p.drafts])).toEqual([
      ["logic", true, 1],
      ["edges", true, 2],
      ["state", true, 0],
    ]);
  });

  it("keeps the most severe copy of a defect two passes both raised", () => {
    const low = { ...FINDING, severity: "low" as const, confidence: 0.9, pass: "logic" };
    const high = { ...FINDING, severity: "high" as const, confidence: 0.4, pass: "edges" };
    const merged = mergePassDrafts([low, high] as unknown as DraftFinding[]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ severity: "high", pass: "edges" });
  });

  it("keeps the drafts of the passes that answered when one fails, and marks the part degraded without a fallback call", async () => {
    const llm = scripted((meta) => (meta.label === "part-0/state/turn1" ? thoughtUntilCap() : tool("submit_review", { findings: [FINDING] })));
    const outcome = await runReviewPart(part, { ...partDeps(llm.complete), generation: passes({ concernPasses: ["logic", "state"] }) });
    expect(llm.labels()).not.toContain("part-0/degraded");
    expect(outcome).toMatchObject({ status: "degraded", path: "one_turn", fallbackCode: "length" });
    expect(outcome.fallbackReason).toMatch(/state pass failed \(length\)/);
    expect(outcome.findings).toHaveLength(1);
    expect(outcome.warnings.some((w) => /^state pass failed: state\/turn1_length/.test(w))).toBe(true);
  });

  it("falls back to the single degraded call only when every pass failed", async () => {
    const llm = scripted((meta) => (meta.label.endsWith("/turn1") ? thoughtUntilCap() : tool("submit_review", { findings: [FINDING] })));
    const outcome = await runReviewPart(part, { ...partDeps(llm.complete), generation: passes({ concernPasses: ["logic", "edges"] }) });
    expect(llm.labels().filter((l) => l === "part-0/degraded")).toHaveLength(1);
    expect(outcome).toMatchObject({ status: "degraded", path: "degraded", findings: [expect.objectContaining({ title: FINDING.title })] });
  });

  it("refuses a lookup asked for on the last turn within the same conversation, keeping the prefix cache", async () => {
    let n = 0;
    const llm = scripted((meta) => {
      if (meta.label.endsWith("/turn2/submit")) return tool("submit_review", { findings: [FINDING] });
      n++;
      return reply({ toolCalls: [{ id: `lk${n}`, name: "read_file", arguments: JSON.stringify({ path: "src/tax.ts" }) }], finishReason: "tool_calls" });
    });
    const outcome = await runReviewPart(part, {
      ...partDeps(llm.complete),
      reasoningEffort: "none",
      lookups: async (calls) => lookupRound(calls),
      generation: passes({ lookupRounds: 1 }),
    });
    expect(llm.labels()).toEqual(["part-0/logic/turn1", "part-0/logic/turn2", "part-0/logic/turn2/submit"]);
    const last = llm.call("part-0/logic/turn2")!;
    const refused = llm.call("part-0/logic/turn2/submit")!;
    expect(refused.tools).toEqual(last.tools);
    expect(refused.toolChoice).toEqual(last.toolChoice);
    expect(refused.messages.slice(0, last.messages.length)).toEqual(last.messages);
    expect(refused.messages.slice(last.messages.length)).toMatchObject([
      { role: "assistant", toolCalls: [{ id: "lk2" }] },
      { role: "tool", toolCallId: "lk2", isError: true },
      { role: "user", content: expect.stringContaining("submit_review") },
    ]);
    expect(outcome).toMatchObject({ status: "completed", lookupCalls: 1 });
  });

  it("resends the last turn with submit_review alone when the model asks for a lookup again after the refusal", async () => {
    let n = 0;
    const llm = scripted((meta) => {
      if (meta.label.endsWith("/turn2/submit-only")) return tool("submit_review", { findings: [FINDING] });
      n++;
      return reply({ toolCalls: [{ id: `lk${n}`, name: "read_file", arguments: JSON.stringify({ path: "src/tax.ts" }) }], finishReason: "tool_calls" });
    });
    const outcome = await runReviewPart(part, {
      ...partDeps(llm.complete),
      reasoningEffort: "none",
      lookups: async (calls) => lookupRound(calls),
      generation: passes({ lookupRounds: 1 }),
    });
    expect(llm.labels()).toEqual(["part-0/logic/turn1", "part-0/logic/turn2", "part-0/logic/turn2/submit", "part-0/logic/turn2/submit-only"]);
    expect(llm.call("part-0/logic/turn2")!.tools?.map((t) => t.name)).toContain("read_file");
    const resent = llm.call("part-0/logic/turn2/submit-only")!;
    expect(resent.tools?.map((t) => t.name)).toEqual(["submit_review"]);
    expect(resent.messages).toEqual(llm.call("part-0/logic/turn2")!.messages);
    expect(outcome).toMatchObject({ status: "completed", lookupCalls: 1 });
    expect(outcome.passes).toEqual([{ pass: "logic", sample: 0, ok: true, rounds: 1, drafts: 1 }]);
  });

  it("allows several lookup rounds, then requires a tool call on the last turn, keeping the tool list (prefix cache)", async () => {
    let n = 0;
    const llm = scripted((meta) => {
      if (meta.label.endsWith("/turn3")) return tool("submit_review", { findings: [FINDING] });
      n++;
      return reply({ toolCalls: [{ id: `lk${n}`, name: "read_file", arguments: JSON.stringify({ path: "src/tax.ts" }) }], finishReason: "tool_calls" });
    });
    const outcome = await runReviewPart(part, {
      ...partDeps(llm.complete),
      reasoningEffort: "none",
      lookups: async (calls) => lookupRound(calls),
      generation: passes({ lookupRounds: 2 }),
    });
    expect(llm.labels()).toEqual(["part-0/logic/turn1", "part-0/logic/turn2", "part-0/logic/turn3"]);
    expect(llm.call("part-0/logic/turn2")!.tools?.map((t) => t.name)).toContain("read_file");
    const last = llm.call("part-0/logic/turn3")!;
    // Same tool list as the lookup turns and no named tool_choice (both would miss the prefix cache).
    expect(last.tools?.map((t) => t.name)).toEqual(llm.call("part-0/logic/turn1")!.tools?.map((t) => t.name));
    expect(last.toolChoice).toBe("required");
    expect(String(llm.call("part-0/logic/turn2")!.messages.at(-1)?.content)).toMatch(/1 round left/);
    expect(outcome).toMatchObject({ status: "completed", path: "two_turn", lookupCalls: 2 });
    expect(outcome.lookups).toHaveLength(2);
    expect(outcome.passes).toEqual([{ pass: "logic", sample: 0, ok: true, rounds: 2, drafts: 1 }]);
  });

  it("runs the intent pass with the description and reordered samples of each concern pass", async () => {
    const twoFiles: PartRunInput = {
      ...part,
      pr: { ...pr, description: "Rounds tax to cents." },
      files: ["src/a.ts", "src/b.ts"],
      diff: "### src/a.ts (modified, +1 -0)\n@@ -1 +1,2 @@\n 1 1 a\n   2 +a2\n### src/b.ts (modified, +1 -0)\n@@ -1 +1,2 @@\n 1 1 b\n   2 +b2\n",
    };
    const llm = scripted(() => tool("submit_review", { findings: [] }));
    await runReviewPart(twoFiles, { ...partDeps(llm.complete), generation: passes({ samples: 2, intentPass: true }) });
    expect(llm.labels().sort()).toEqual(["part-0/intent/turn1", "part-0/logic#1/turn1", "part-0/logic/turn1"]);
    const diffOf = (label: string) => String(llm.call(label)!.messages[1]?.content).split("<diff>")[1]!;
    expect(diffOf("part-0/logic/turn1").indexOf("src/a.ts")).toBeLessThan(diffOf("part-0/logic/turn1").indexOf("src/b.ts"));
    expect(diffOf("part-0/logic#1/turn1").indexOf("src/b.ts")).toBeLessThan(diffOf("part-0/logic#1/turn1").indexOf("src/a.ts"));
    expect(String(llm.call("part-0/intent/turn1")!.messages[1]?.content)).toContain("Rounds tax to cents.");
    expect(String(llm.call("part-0/logic/turn1")!.messages[1]?.content)).not.toContain("Rounds tax to cents.");
  });
});

describe("side passes fall back to a fast pass instead of being left out", () => {
  const input = { kind: "security_pass" as const, pr, material: "src/total.ts: adds tax", allowedPaths: new Set(["src/total.ts"]) };

  it("answers with a non-thinking pass when the thinking pass produced no tool call", async () => {
    const llm = scripted((meta) => (meta.label === "security_pass" ? thoughtUntilCap() : tool("submit_review", { findings: [], summary: "No security surface." })));
    const outcome = await runSidePass(input, { complete: llm.complete, budget: budget(), models });
    expect(llm.labels()).toEqual(["security_pass", "security_pass/fast"]);
    expect(llm.call("security_pass/fast")).toMatchObject({ reasoningMode: "none", toolChoice: { name: "submit_review" } });
    expect(outcome).toMatchObject({ status: "completed", degraded: true, fallbackCode: "length" });
  });

  it("is left out only when the fast pass fails too, with both reasons", async () => {
    const llm = scripted((meta) => (meta.label === "security_pass" ? reply({ text: "" }) : reply({ text: "" })));
    const outcome = await runSidePass(input, { complete: llm.complete, budget: budget(), models });
    expect(outcome.status).toBe("left_out");
    expect(outcome.reason).toMatch(/no submit_review call; fast pass failed: no submit_review call/);
  });
});

describe("verification never reads a failed answer as a verdict", () => {
  const items: VerifyItem[] = ["a", "b", "c"].map((id) => ({
    draft: { id, path: "src/total.ts", line: 4, severity: "high", category: "correctness", confidence: 0.8, title: `Finding ${id}`, body: "The total skips tax." },
    material: { hunk: "", surrounding: "" },
  }));
  const confirm = () =>
    tool("submit_verdict", { verdict: "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: ["src/total.ts:4"], reason: "line 4 shows it" });

  it("verifies every draft in its own call, and an unreadable answer gets one repair", async () => {
    const llm = scripted((meta) => (meta.label === "verify/0/turn1" || meta.label === "verify/0/turn1/repair" ? reply({ text: "Hmm." }) : confirm()));
    const outcome = await runVerification(pr, items, { complete: llm.complete, budget: budget(), model: "m", rounds: 0 });
    expect(llm.labels().sort()).toEqual(["verify/0/retry", "verify/0/turn1", "verify/0/turn1/repair", "verify/1/turn1", "verify/2/turn1"]);
    expect(outcome.failedIds).toEqual([]);
    expect(outcome.results.map((r) => r.verdict?.verdict)).toEqual(["confirmed", "confirmed", "confirmed"]);
    expect(outcome.notices).toEqual(["verifier: 3 finding(s) checked one at a time (3 confirmed)", "verifier: 1 retried without thinking, 1 answered"]);
  });

  it("retries an investigation that thought until the cap without thinking", async () => {
    const llm = scripted((meta) => (meta.label === "verify/0/turn1" ? thoughtUntilCap() : confirm()));
    const outcome = await runVerification(pr, items.slice(0, 1), { complete: llm.complete, budget: budget(), model: "m", rounds: 0 });
    // No repair of reasoning alone, and the retry does not think.
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/retry"]);
    expect(llm.call("verify/0/retry")?.reasoningMode).toBe("none");
    expect(outcome.results[0]).toMatchObject({ status: "verified", retried: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("diagnostics, summary coherence and incremental scope", () => {
  it("aggregates fallback reasons per stage into the review diagnostics", () => {
    const fallbacks = stageFallbacks(
      [
        { status: "degraded", fallbackCode: "length" },
        { status: "degraded", fallbackCode: "length" },
        { status: "degraded", fallbackCode: "no_tool_call" },
        { status: "failed", failureCode: "timeout" },
        { status: "completed", recoveredBy: "text_json" },
        null,
      ],
      [{ kind: "security_pass", status: "completed", degraded: true, fallbackCode: "no_tool_call", fallbackReason: "no submit_review call" }],
    );
    expect(fallbacks).toEqual({
      partsDegraded: { length: 2, no_tool_call: 1 },
      partsFailed: { timeout: 1 },
      sidePassesDegraded: [{ stage: "security_pass", code: "no_tool_call", reason: "no submit_review call" }],
      recovered: { text_json: 1 },
    });
    expect(stageFallbacks([{ status: "completed" }], [])).toBeUndefined();

    const diagnostics = {
      parts: { total: 5, completed: 1, degraded: 3, failed: 1, hedged: 0 },
      lookups: { calls: 0, tokens: 0 },
      stageLeftOut: [],
      incrementalFallback: "prior_incomplete",
      incrementalFallbackDetail: "partial verdict, 2 degraded part(s)",
      ...(fallbacks ? { fallbacks } : {}),
    } as unknown as ReviewDiagnostics;
    expect(diagnosticNotes(diagnostics)).toEqual([
      "parts: 5 reviewed in parallel, 3 degraded (2 length, 1 no tool call), 1 failed (1 timeout)",
      "security pass degraded (no tool call)",
      "structured output recovered: 1 text json",
      "full PR diff reviewed: the previous round was incomplete (partial verdict, 2 degraded part(s))",
    ]);
  });

  it("keeps only neutral summary sentences: the body never describes a defect that is not posted", () => {
    expect(
      neutralSummary("Adds tax to invoice totals. The rounding is wrong, so totals drift by a cent. Touches `src/billing/tax.ts` and its callers."),
    ).toBe("Adds tax to invoice totals. Touches `src/billing/tax.ts` and its callers.");
    expect(neutralSummary("I found a race condition in the cache. This could crash the worker.")).toBe("");
    expect(neutralSummary("Refactors the retry loop; risk concentrates in the backoff timing.")).toBe(
      "Refactors the retry loop; risk concentrates in the backoff timing.",
    );
  });

  it.each([
    ["missing verdict", { publish: {} }, "its verdict is unavailable"],
    ["unknown verdict", { publish: { verdict: { verdict: "unknown" } } }, "its verdict is unavailable"],
    ["empty counters", { trace: { diagnostics: { parts: {} } } }, "its part diagnostics are unavailable"],
    ["missing failed count", { trace: { diagnostics: { parts: { degraded: 0 } } } }, "its part diagnostics are unavailable"],
    ["missing degraded count", { trace: { diagnostics: { parts: { failed: 0 } } } }, "its part diagnostics are unavailable"],
    ["missing ungraded IDs", { critique: { outcome: {} } }, "its critique record is unavailable"],
    ["missing draft count and critique", { trace: { diagnostics: { parts: { degraded: 0, failed: 0 } } }, critique: null }, "its critique record is unavailable"],
  ] as const)("rejects an incomplete incremental baseline with %s", (_, patch, reason) => {
    expect(priorRoundGaps({
      trace: { diagnostics: { findingsDrafted: 1, parts: { degraded: 0, failed: 0 } } },
      critique: { outcome: { ungradedIds: [] } },
      publish: { verdict: { verdict: "approve" } },
      ...patch,
    })).toEqual([reason]);
  });

  it("recovers missing version 1 ungraded IDs from batches and retries only with complete evidence", () => {
    const base = {
      trace: { diagnostics: { findingsDrafted: 2, parts: { degraded: 0, failed: 0 } } },
      publish: { verdict: { verdict: "comment" } },
    };
    const batch = { status: "graded", findingIds: ["a", "b"], ungradedIds: ["b"] };
    const retry = { status: "graded", findingIds: ["b"], retryOf: 0, ungradedIds: [] };
    const legacy = { version: 1, outcome: { batches: [batch, retry] } };
    expect(priorRoundGaps({ ...base, critique: legacy })).toEqual([]);
    expect(priorRoundGaps({ ...base, critique: { outcome: { batches: [{ ...batch, ungradedIds: [] }] } } })).toEqual([]);
    expect(priorRoundGaps({ ...base, critique: { outcome: { batches: [batch] } } })).toEqual(["1 draft(s) withheld without a grade"]);
    const unavailable = ["its critique record is unavailable"];
    expect(priorRoundGaps({ ...base, critique: { ...legacy, version: 2 } })).toEqual(unavailable);
    expect(priorRoundGaps({ ...base, critique: { ...legacy, decisions: [{ deferred: true }] } })).toEqual(unavailable);
    expect(priorRoundGaps({ ...base, critique: { outcome: { batches: [] } } })).toEqual(unavailable);
    expect(priorRoundGaps({ ...base, critique: { outcome: { batches: [{ status: "graded", findingIds: ["a", "b"] }] } } })).toEqual(unavailable);
    expect(priorRoundGaps({ ...base, critique: { outcome: { batches: [{ ...batch, findingIds: ["a"], ungradedIds: [] }] } } })).toEqual(unavailable);
  });

  it("treats a previous round as incomplete when it was partial, degraded, or left drafts ungraded", () => {
    const complete = {
      trace: { diagnostics: { parts: { degraded: 0, failed: 0 } } },
      critique: { outcome: { batches: [{ status: "graded", findingIds: ["a"] }], ungradedIds: [] } },
      publish: { verdict: { verdict: "request_changes" } },
    };
    expect(priorRoundGaps(complete)).toEqual([]);
    expect(priorRoundGaps({ ...complete, trace: null })).toEqual(["its trace is unavailable"]);
    // Drafts existed but critique.json never reached R2: no proof they were verified.
    expect(
      priorRoundGaps({ ...complete, trace: { diagnostics: { findingsDrafted: 2, parts: { degraded: 0, failed: 0 } } }, critique: null }),
    ).toEqual(["its critique record is unavailable"]);
    expect(priorRoundGaps({ ...complete, trace: { diagnostics: { findingsDrafted: 0, parts: { degraded: 0, failed: 0 } } }, critique: null })).toEqual([]);
    // A trace without part counters cannot prove its parts were complete.
    expect(priorRoundGaps({ ...complete, trace: { diagnostics: {} } })).toEqual(["its part diagnostics are unavailable"]);
    expect(
      priorRoundGaps({
        trace: { diagnostics: { parts: { degraded: 3, failed: 1 } } },
        critique: { outcome: { batches: [{ status: "unparseable", findingIds: ["a", "b"] }], ungradedIds: ["b"] } },
        publish: { verdict: { verdict: "partial" } },
      }),
    ).toEqual(["partial verdict", "3 degraded part(s)", "1 failed part(s)", "1 critique batch(es) without grades", "1 draft(s) withheld without a grade"]);
    // A failed batch whose drafts were all graded by single-draft retries left nothing unverified.
    expect(
      priorRoundGaps({
        ...complete,
        critique: { outcome: { batches: [{ status: "failed", findingIds: ["a"] }, { status: "graded", findingIds: ["a"], retryOf: 0 }], ungradedIds: [] } },
      }),
    ).toEqual([]);
    // Minor degradation on a large multi-part PR (≤25% degraded, 0 failed) still keeps the incremental baseline.
    expect(priorRoundGaps({ ...complete, trace: { diagnostics: { parts: { total: 8, degraded: 1, failed: 0 } } } })).toEqual([]);
    expect(priorRoundGaps({ ...complete, trace: { diagnostics: { parts: { total: 8, degraded: 2, failed: 0 } } } })).toEqual([]);
    expect(priorRoundGaps({ ...complete, trace: { diagnostics: { parts: { total: 8, degraded: 3, failed: 0 } } } })).toEqual(["3 degraded part(s)"]);
    expect(priorRoundGaps({ ...complete, trace: { diagnostics: { parts: { total: 1, degraded: 1, failed: 0 } } } })).toEqual(["1 degraded part(s)"]);
  });

  it("lists ungraded serious drafts under 'Needs a human look' and never approves", () => {
    const diff = [
      "diff --git a/src/total.ts b/src/total.ts",
      "--- a/src/total.ts",
      "+++ b/src/total.ts",
      "@@ -1,2 +1,2 @@",
      " export function total(amount: number) {",
      "-  return amount;",
      "+  return amount + tax(amount);",
      "",
    ].join("\n");
    const plan = planPublication({
      findings: [],
      files: parseUnifiedDiff(diff),
      filesChanged: 1,
      filesReviewed: 1,
      filesSkipped: 0,
      filesExcluded: 0,
      skippedFiles: [],
      needsHumanLook: [{ path: "src/total.ts", line: 2, severity: "high", title: "Tax is added without rounding" }],
    });
    expect(plan.event).toBe("COMMENT");
    expect(plan.verdict.verdict).not.toBe("approve");
    expect(plan.comments).toEqual([]);
    expect(plan.body).toContain("### Needs a human look");
    expect(plan.body).toContain("Tax is added without rounding");
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe("the posting boundary never publishes raw tool markup", () => {
  const DSML = '<｜DSML｜function_calls>\n<｜DSML｜invoke name="search_files">\n<｜DSML｜parameter name="pattern" string="true">tax(</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜function_calls>';

  it("sanitizes every posting method of an adapter and leaves other calls alone", async () => {
    const sent: unknown[][] = [];
    const adapter = {
      createIssueComment: async (...args: unknown[]) => sent.push(args),
      replyToReviewComment: async (...args: unknown[]) => sent.push(args),
      submitPullRequestReview: async (...args: unknown[]) => sent.push(args),
      getPullRequest: async (...args: unknown[]) => sent.push(args),
    };
    const github = guardOutbound(adapter);
    expect(guardOutbound(github)).toBe(github);
    await github.createIssueComment("acme", "shop", 7, DSML);
    await github.replyToReviewComment("acme", "shop", 7, 99, `Checked it.\n${DSML}`);
    await github.submitPullRequestReview("acme", "shop", 7, { event: "COMMENT", body: `Summary\n${DSML}`, comments: [{ path: "a.ts", line: 1, body: `Fix\n${DSML}` }] });
    await github.getPullRequest("acme", "shop", DSML);
    expect(sent[0]![3]).toBe(UNREADABLE_ANSWER);
    expect(sent[1]![4]).toBe("Checked it.");
    expect(sent[2]![3]).toEqual({ event: "COMMENT", body: "Summary", comments: [{ path: "a.ts", line: 1, body: "Fix" }] });
    expect(sent[3]![2]).toBe(DSML);
  });

  it("keeps markup quoted in code and guards the real client", async () => {
    const bodies: string[] = [];
    const client = new GitHubClient({
      auth: { token: "ghs_outboundguardtoken0123456789" },
      sleep: async () => undefined,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")).body);
        return new Response(JSON.stringify({ id: 1, node_id: "IC_1", body: "", user: { login: "prunae[bot]" }, html_url: "https://github.com/x", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const github = guardOutbound(client);
    const quoted = "The parser mishandles `<｜DSML｜invoke name=\"x\">` input.";
    await github.createIssueComment("acme", "shop", 7, quoted);
    await github.createIssueComment("acme", "shop", 7, `Answer.\n${DSML}`);
    expect(bodies).toEqual([quoted, "Answer."]);
  });
});
