import { describe, expect, it } from "vitest";
import { GitHubClient } from "../src/github/client.ts";
import { guardOutbound, UNREADABLE_ANSWER } from "../src/github/outbound.ts";
import type { LlmRequest } from "../src/llm/index.ts";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { BudgetTracker, planReviewBudget, resolveBudgetSettings } from "../src/review/budget.ts";
import { runCritique, type CritiqueItem } from "../src/review/critique.ts";
import { diagnosticNotes, planPublication } from "../src/review/publish.ts";
import { runReviewPart, runSidePass, type CompleteFn, type LlmCallMeta, type PartRunInput } from "../src/review/runner.ts";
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

const partDeps = (complete: CompleteFn) => ({
  complete,
  budget: budget(),
  models,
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
    const llm = scripted((meta) => (meta.label === "part-0/turn1" ? thoughtUntilCap() : tool("submit_review", { findings: [FINDING], summary: "Adds tax." })));
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/turn1", "part-0/degraded"]);
    expect(outcome).toMatchObject({ status: "degraded", path: "degraded", fallbackCode: "length" });
    expect(outcome.fallbackReason).toMatch(/^turn1_length/);
    expect(outcome.findings).toHaveLength(1);
    expect(llm.call("part-0/degraded")).toMatchObject({ reasoningMode: "none", toolChoice: { name: "submit_review" }, model: "deepseek-v4.1-flash-eco" });
  });

  it("reads a JSON answer in the text as a one-turn submission", async () => {
    const llm = scripted(() => reply({ text: `Review done.\n\`\`\`json\n${JSON.stringify({ findings: [FINDING], summary: "Adds tax." })}\n\`\`\`\nThanks.` }));
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/turn1"]);
    expect(outcome).toMatchObject({ status: "completed", path: "one_turn", recoveredBy: "text_json" });
    expect(outcome.findings[0]?.title).toBe(FINDING.title);
    expect(outcome.warnings).toContain("submission recovered from text json");
  });

  it("converts a prose answer with one cheap repair call", async () => {
    const llm = scripted((meta) =>
      meta.label === "part-0/turn1"
        ? reply({ text: "The change adds tax but never rounds it, see line 4 of src/total.ts (high severity)." })
        : tool("submit_review", { findings: [FINDING], summary: "Adds tax." }),
    );
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/turn1", "part-0/turn1/repair"]);
    expect(llm.call("part-0/turn1/repair")).toMatchObject({ reasoningMode: "none", toolChoice: { name: "submit_review" }, model: models.degraded });
    expect(outcome).toMatchObject({ status: "completed", path: "one_turn", recoveredBy: "repair" });
    expect(outcome.findings).toHaveLength(1);
  });

  it("degrades when the repair finds no conclusion in the answer", async () => {
    const llm = scripted((meta) =>
      meta.label === "part-0/turn1"
        ? reply({ text: "First I will read the callers of tax(), then decide." })
        : meta.label === "part-0/turn1/repair"
          ? tool("submit_review", { findings: [], inconclusive: true })
          : tool("submit_review", { findings: [], summary: "Adds tax." }),
    );
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/turn1", "part-0/turn1/repair", "part-0/degraded"]);
    expect(outcome).toMatchObject({ status: "degraded", fallbackCode: "inconclusive" });
  });

  it("repairs invalid JSON arguments (unescaped quotes in evidence) without another call", async () => {
    const broken = `{"findings":[{"path":"src/total.ts","line":4,"severity":"high","category":"correctness","confidence":0.9,"title":"Label is "Total"","body":"Prints "Total" twice.","evidence":"label("Total");"}],"summary":"Adds tax."}`;
    const llm = scripted(() => tool("submit_review", broken));
    const outcome = await runReviewPart(part, partDeps(llm.complete));
    expect(llm.labels()).toEqual(["part-0/turn1"]);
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

describe("self-critique splits failed batches into single-draft retries", () => {
  const items: CritiqueItem[] = ["a", "b", "c"].map((id) => ({
    draft: { id, path: "src/total.ts", line: 4, severity: "high", category: "correctness", confidence: 0.8, title: `Finding ${id}`, body: "The total skips tax." },
    material: { hunk: "", surrounding: "", lookups: "" },
  }));
  const gradeAll = (request: LlmRequest) => {
    const user = String(request.messages.find((m) => m.role === "user")?.content ?? "");
    const ids = [...user.matchAll(/<finding id="(F\d+)">/g)].map((m) => m[1]);
    return tool("submit_grades", { grades: ids.map((id) => ({ id, grade: "proven", reason: "line 4 shows it" })) });
  };

  it("grades every draft of an unparseable batch one at a time and reports why", async () => {
    const llm = scripted((meta, request) =>
      meta.label === "critique/batch-0" || meta.label === "critique/batch-0/repair" ? reply({ text: "Hmm." }) : gradeAll(request),
    );
    const outcome = await runCritique(pr, items, { complete: llm.complete, budget: budget(), model: "m", batchSize: 6 });
    expect(llm.labels().filter((l) => l.includes("/retry-"))).toHaveLength(3);
    expect(outcome.ungradedIds).toEqual([]);
    expect(Object.keys(outcome.grades).sort()).toEqual(["a", "b", "c"]);
    expect(outcome.notices).toEqual([
      "self-critique: 1 of 1 batch(es) failed or answered unparseably (1 no tool call)",
      "self-critique: 3 draft(s) retried one at a time, 3 graded",
    ]);
  });

  it("retries a batch that thought until the cap without thinking", async () => {
    const llm = scripted((meta, request) => (meta.label === "critique/batch-0" ? thoughtUntilCap() : gradeAll(request)));
    const outcome = await runCritique(pr, items, { complete: llm.complete, budget: budget(), model: "m", batchSize: 6 });
    expect(outcome.batches[0]).toMatchObject({ status: "unparseable", code: "length" });
    // No repair of reasoning alone, and the single-draft retries do not think.
    expect(llm.labels()).not.toContain("critique/batch-0/repair");
    const retries = llm.seen.filter((s) => s.label.includes("/retry-"));
    expect(retries.map((r) => r.request.reasoningMode)).toEqual(["none", "none", "none"]);
    expect(outcome.ungradedIds).toEqual([]);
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
