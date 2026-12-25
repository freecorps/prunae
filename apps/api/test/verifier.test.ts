import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "@freecorps/prunae-core";
import { LlmError, type LlmRequest } from "../src/llm/index.ts";
import { BudgetTracker, planReviewBudget, resolveBudgetSettings } from "../src/review/budget.ts";
import {
  LAST_ROUND_INSTRUCTION,
  RECHECK_SYSTEM_PROMPT,
  VERIFY_SYSTEM_PROMPT,
  buildVerifyUserMessage,
  contextExcerpt,
  enclosingSymbolExcerpt,
  isAddedLine,
  parseDecidingLines,
  parseFixVerdict,
  parseVerdict,
  runVerification,
  selectDraftsToVerify,
  verificationOrder,
  type VerifyItem,
} from "../src/review/critique.ts";
import { executeLookups, type LookupSource } from "../src/review/lookups.ts";
import type { CompleteFn, LlmCallMeta } from "../src/review/runner.ts";

// ---------------------------------------------------------------------------------------------------------------
// Scripted completions keyed by call label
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

const call = (name: string, args: unknown, id = "call_0") => ({ id, name, arguments: typeof args === "string" ? args : JSON.stringify(args) });
const tools = (...calls: ReturnType<typeof call>[]): Result => reply({ toolCalls: calls, finishReason: "tool_calls" });
const verdict = (args: Record<string, unknown>) => tools(call("submit_verdict", args));

const CONFIRMED = { verdict: "confirmed", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: ["src/total.ts:4"], reason: "Line 4 drops the tax." };

function scripted(handler: (meta: LlmCallMeta, request: LlmRequest) => Result | Promise<Result>) {
  const seen: { label: string; request: LlmRequest }[] = [];
  const complete: CompleteFn = async (request, meta) => {
    seen.push({ label: meta.label, request });
    return handler(meta, request);
  };
  return { complete, seen, labels: () => seen.map((s) => s.label), call: (label: string) => seen.find((s) => s.label === label)?.request };
}

const budget = (seconds = 300) => new BudgetTracker(planReviewBudget(Date.now(), resolveBudgetSettings({ timeBudgetSeconds: seconds })));
const pr = { owner: "acme", repo: "shop", number: 7, title: "Fix totals", author: "dev", description: "Adds tax.", headSha: "h".repeat(40), baseSha: "b".repeat(40) };

const HEAD: Record<string, string> = {
  "src/total.ts": ["import { tax } from './tax';", "", "export function total(amount: number) {", "  return amount;", "}", ""].join("\n"),
  "src/tax.ts": ["export function tax(amount: number) {", "  if (amount < 0) throw new Error('negative');", "  return amount * 0.2;", "}", ""].join("\n"),
  "src/checkout.ts": ["import { total } from './total';", "export const pay = (n: number) => total(n);", ""].join("\n"),
};
const source: LookupSource = {
  getFile: async (sha, path) => {
    const text = sha === pr.headSha ? HEAD[path] : undefined;
    return text === undefined ? { kind: "missing", path } : { kind: "text", path, text, size: text.length };
  },
  getTree: async (sha) => ({ sha, truncated: false, files: Object.entries(HEAD).map(([path, text]) => ({ path, size: text.length })) }),
};
const lookups = (calls: Parameters<typeof executeLookups>[0]) => executeLookups(calls, { source, headSha: pr.headSha, baseSha: pr.baseSha });

const item = (id: string, extra: Partial<VerifyItem["draft"]> = {}): VerifyItem => ({
  draft: { id, path: "src/total.ts", line: 4, severity: "high", category: "correctness", confidence: 0.8, title: `Total skips tax (${id})`, body: "total() never adds tax.", ...extra },
  material: { hunk: "@@ -4 +4 @@\n4 4 +  return amount;", surrounding: "4 |   return amount;" },
});

const userOf = (request: LlmRequest | undefined) => String(request?.messages.find((m) => m.role === "user")?.content ?? "");

// ---------------------------------------------------------------------------------------------------------------

describe("verifier instructions", () => {
  // Pilot PR #109: a real type error was refuted only because the description called it deliberate.
  it("lets intent refute a design choice, never an admitted failure", () => {
    expect(VERIFY_SYSTEM_PROMPT).toContain("a design choice the author plainly intends");
    expect(VERIFY_SYSTEM_PROMPT).toContain("An admission that the code is broken does not");
    expect(VERIFY_SYSTEM_PROMPT).toContain("Code the repository's build or type check covers is reached by that check");
  });
});

describe("per-finding verifier loop", () => {
  it("investigates over several lookup rounds, then must submit, and records the evidence", async () => {
    const llm = scripted((meta) => {
      if (meta.label === "verify/0/turn1") return tools(call("find_usages", { symbol: "total" }, "look_1"));
      if (meta.label === "verify/0/turn2") return tools(call("read_file", { path: "src/tax.ts", startLine: 1, endLine: 4 }, "look_2"));
      return verdict(CONFIRMED);
    });
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", reasoningEffort: "high", rounds: 2, lookups });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn2", "verify/0/turn3"]);
    // Fresh context with the closed question; lookups offered until the last round, which may only submit.
    const first = llm.call("verify/0/turn1")!;
    expect(first.messages[0]).toEqual({ role: "system", content: VERIFY_SYSTEM_PROMPT });
    expect(first.messages).toHaveLength(2);
    expect(userOf(first)).toContain("<claim>\nLocation: src/total.ts:4");
    expect(userOf(first)).toContain("up to 2 round(s)");
    expect(first).toMatchObject({ reasoningMode: "thinking", reasoningEffort: "high", toolChoice: "auto" });
    expect(first.tools?.map((t) => t.name)).toEqual(["read_file", "search_files", "find_usages", "submit_verdict"]);
    const last = llm.call("verify/0/turn3")!;
    // Same tool list as the lookup turns and no named tool_choice (both would miss the prefix cache).
    expect(last.tools?.map((t) => t.name)).toEqual(["read_file", "search_files", "find_usages", "submit_verdict"]);
    expect(last.toolChoice).toBe("required");
    expect(last.messages.filter((m) => m.role === "tool").map((m) => (m as { content: string }).content).join("\n")).toContain("2 |   if (amount < 0) throw new Error('negative');");
    expect(last.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("last lookup round") });

    const [result] = outcome.results;
    expect(result).toMatchObject({ status: "verified", lookupRounds: 2, retried: false, verdict: { verdict: "confirmed", reachable: true, introducedByPr: true, actionable: true } });
    expect(result!.lookups.map((l) => l.tool)).toEqual(["find_usages", "read_file"]);
    expect(result!.verdict!.decidingLines).toEqual([{ path: "src/total.ts", line: 4 }]);
    expect(outcome.failedIds).toEqual([]);
    expect(outcome.notices[0]).toBe("verifier: 1 finding(s) checked one at a time (1 confirmed); 2 lookup round(s)");
  });

  it("looks first when a verdict arrives together with lookups, then asks again", async () => {
    const llm = scripted((meta) => {
      if (meta.label === "verify/0/turn1") {
        return tools(call("submit_verdict", { ...CONFIRMED, verdict: "refuted" }, "early"), call("read_file", { path: "src/tax.ts", startLine: 1, endLine: 4 }, "look_1"));
      }
      return verdict(CONFIRMED);
    });
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 2, lookups });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn2"]);
    // Only the lookup is replayed into the conversation; the premature verdict is not.
    const second = llm.call("verify/0/turn2")!;
    expect(second.messages.some((m) => m.role === "tool" && String(m.content).includes("throw new Error('negative')"))).toBe(true);
    expect(JSON.stringify(second.messages)).not.toContain('"early"');
    expect(outcome.results[0]).toMatchObject({ status: "verified", lookupRounds: 1, verdict: { verdict: "confirmed" } });
    expect(outcome.results[0]!.warnings).toContain("verdict sent together with lookups; looked first and asked again");
  });

  it("keeps the verdict sent with the lookups when the follow-up turn fails", async () => {
    const llm = scripted((meta) => {
      if (meta.label === "verify/0/turn1") {
        return tools(call("submit_verdict", { ...CONFIRMED, verdict: "refuted" }, "early"), call("read_file", { path: "src/tax.ts" }, "look_1"));
      }
      throw Object.assign(new Error("stream stalled"), { category: "timeout" });
    });
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 2, lookups });
    // No retry: a thinking verdict is already in hand.
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn2"]);
    expect(outcome.results[0]).toMatchObject({ status: "verified", retried: false, lookupRounds: 1, verdict: { verdict: "refuted" } });
    expect(outcome.results[0]!.warnings.some((w) => w.startsWith("no answer after the lookups"))).toBe(true);
    expect(outcome.failedIds).toEqual([]);
  });

  it("reads a refuted verdict with its corrected severity", async () => {
    const llm = scripted(() =>
      verdict({ verdict: "refuted", reachable: false, introduced_by_pr: true, actionable: false, deciding_lines: ["src/tax.ts:2"], reason: "tax() guards negatives.", corrected_severity: "low" }),
    );
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", lookups });
    expect(outcome.results[0]).toMatchObject({ status: "verified", verdict: { verdict: "refuted", correctedSeverity: "low", decidingLines: [{ path: "src/tax.ts", line: 2 }] } });
  });

  it("keeps undetermined as an answer, not a failure", async () => {
    const llm = scripted(() => verdict({ verdict: "Undetermined", reachable: true, introduced_by_pr: true, actionable: true, deciding_lines: [], reason: "The caller is not visible." }));
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 0 });
    expect(outcome.results[0]).toMatchObject({ status: "verified", verdict: { verdict: "undetermined", reachable: true } });
    expect(outcome.failedIds).toEqual([]);
    // Without lookups the only tool is the verdict.
    expect(llm.call("verify/0/turn1")!.tools?.map((t) => t.name)).toEqual(["submit_verdict"]);
    expect(userOf(llm.call("verify/0/turn1"))).toContain("Lookups: none available.");
  });

  it("retries a failed investigation once without thinking, keeping the conversation prefix and tool list cached", async () => {
    const llm = scripted((meta) => {
      if (meta.label === "verify/0/turn1") return tools(call("read_file", { path: "src/tax.ts" }, "look_1"));
      if (meta.label === "verify/0/turn2") throw Object.assign(new Error("stream stalled"), { category: "timeout" });
      return verdict(CONFIRMED);
    });
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 2, lookups });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn2", "verify/0/retry"]);
    const prev = llm.call("verify/0/turn2")!;
    const retry = llm.call("verify/0/retry")!;
    expect(retry).toMatchObject({ reasoningMode: "none", tools: prev.tools, toolChoice: "required" });
    expect(retry.messages.slice(0, prev.messages.length)).toEqual(prev.messages);
    expect(retry.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("No further lookups are available") });
    expect(String(retry.messages.at(-1)?.content ?? "")).not.toContain("Your lookups were not run");
    expect(JSON.stringify(retry.messages)).toContain("throw new Error('negative')");
    expect(outcome.results[0]).toMatchObject({ status: "verified", retried: true, verdict: { verdict: "confirmed" } });
    expect(outcome.notices).toContain("verifier: 1 retried without thinking, 1 answered");
  });

  it("falls back to submit-only if the cached non-thinking retry still requests a lookup", async () => {
    const llm = scripted((meta) => {
      if (meta.label === "verify/0/turn1") return tools(call("read_file", { path: "src/tax.ts" }, "look_1"));
      if (meta.label === "verify/0/turn2") return reply({ reasoning: "still thinking…", finishReason: "length" });
      if (meta.label === "verify/0/retry") return tools(call("read_file", { path: "src/total.ts" }, "look_2"));
      return verdict(CONFIRMED);
    });
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 1, lookups });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn2", "verify/0/retry", "verify/0/retry/submit-only"]);
    // `turn2` already ended with LAST_ROUND_INSTRUCTION, so `retry` sent the exact same messages prefix.
    expect(llm.call("verify/0/retry")!.messages).toEqual(llm.call("verify/0/turn2")!.messages);
    const forced = llm.call("verify/0/retry/submit-only")!;
    expect(forced).toMatchObject({ reasoningMode: "none", toolChoice: { name: "submit_verdict" } });
    expect(forced.tools?.map((t) => t.name)).toEqual(["submit_verdict"]);
    expect(userOf(forced)).toContain("<lookup_results>");
    expect(outcome.results[0]).toMatchObject({ status: "verified", retried: true, verdict: { verdict: "confirmed" } });
  });

  it("places shared PR and file context before the finding-specific claim for prefix caching", () => {
    const msg = buildVerifyUserMessage(pr, { ...item("a"), material: { ...item("a").material, context: "## Repository instructions\nCheck taxes." } }, 1);
    expect(msg.indexOf("<context>")).toBeLessThan(msg.indexOf("<diff"));
    expect(msg.indexOf("<diff")).toBeLessThan(msg.indexOf("<claim>"));
    expect(LAST_ROUND_INSTRUCTION).toContain("undetermined");
  });

  it("caps verified drafts by severity then confidence while keeping order", () => {
    const list = [
      { id: "1", severity: "low" as const, confidence: 0.9 },
      { id: "2", severity: "high" as const, confidence: 0.6 },
      { id: "3", severity: "medium" as const, confidence: 0.5 },
      { id: "4", severity: "medium" as const, confidence: 0.9 },
      { id: "5", severity: "critical" as const, confidence: 0.4 },
    ];
    const { kept, skipped } = selectDraftsToVerify(list, 3);
    expect(kept.map((d) => d.id)).toEqual(["2", "4", "5"]);
    expect(skipped.map((d) => d.id)).toEqual(["1", "3"]);
  });

  it("refuses a lookup asked for after the last round within the conversation, keeping reasoning and cache", async () => {
    const llm = scripted((meta) =>
      meta.label === "verify/0/turn2/submit" ? verdict(CONFIRMED) : tools(call("find_usages", { symbol: "total" }, `look_${meta.label.slice(-1)}`)),
    );
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", reasoningEffort: "high", rounds: 1, lookups });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn2", "verify/0/turn2/submit"]);
    const last = llm.call("verify/0/turn2")!;
    const refused = llm.call("verify/0/turn2/submit")!;
    expect(refused).toMatchObject({ reasoningMode: "thinking", tools: last.tools, toolChoice: "required" });
    expect(refused.messages.slice(0, last.messages.length)).toEqual(last.messages);
    expect(refused.messages.slice(last.messages.length)).toMatchObject([{ role: "assistant" }, { role: "tool", toolCallId: "look_2", isError: true }, { role: "user" }]);
    expect(outcome.results[0]).toMatchObject({ status: "verified", retried: false, lookupRounds: 1 });
  });

  it("refuses only once: a model that keeps asking goes to the retry without thinking", async () => {
    const llm = scripted((meta) => (meta.label.endsWith("/retry") ? verdict(CONFIRMED) : tools(call("find_usages", { symbol: "total" }))));
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", reasoningEffort: "high", rounds: 1, lookups });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn2", "verify/0/turn2/submit", "verify/0/retry"]);
    expect(outcome.results[0]).toMatchObject({ status: "verified", retried: true });
  });

  it("lets a call wait for a slot as long as the stage lasts, apart from the time it may run", async () => {
    const llm = scripted(() => ({ ...verdict(CONFIRMED), queuedMs: 70_000 }));
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", reasoningEffort: "high", rounds: 0 });
    const sent = llm.call("verify/0/turn1")!;
    expect(sent.deadlineMs).toBe(90_000);
    expect(sent.admissionMs).toBeGreaterThan(280_000);
    expect(sent.admissionMs).toBeLessThanOrEqual(285_000);
    expect(outcome.results[0]!.calls[0]).toMatchObject({ ok: true, queuedMs: 70_000 });
    expect(outcome.notices.join()).toContain("waited 70 s in total for an endpoint slot");
  });

  it("names the causes of failed calls in the notices", async () => {
    const llm = scripted((meta) => {
      if (meta.label.endsWith("/turn1")) throw Object.assign(new LlmError("timeout", "LLM call exceeded its 90000ms deadline"), { queuedMs: 61_000 });
      return verdict(CONFIRMED);
    });
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 0 });
    expect(outcome.notices).toContain("verifier: failed calls (1 timeout)");
    expect(outcome.notices.join()).toContain("waited 61 s in total for an endpoint slot");
  });

  it("waits for a slot when the plan refuses a call, instead of dropping the verdict", async () => {
    let refused = 0;
    const llm = scripted((meta) => {
      if (meta.label === "verify/0/turn1" && refused < 2) {
        refused += 1;
        throw new LlmError("concurrency_limit", "LLM request failed with HTTP 400: [code=tier_limit_exceeded] Plan concurrency limit exceeded (20).", { status: 400, code: "tier_limit_exceeded" });
      }
      return verdict(CONFIRMED);
    });
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 0, sleep });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn1", "verify/0/turn1"]);
    expect(waits).toHaveLength(2);
    expect(outcome.results[0]).toMatchObject({ status: "verified", retried: false, verdict: { verdict: "confirmed" } });
    expect(outcome.results[0]!.calls[0]).toMatchObject({ ok: true, attempts: 3 });
    expect(outcome.failedIds).toEqual([]);
  });

  it("gives up on refusals after the retry allowance and reports the item without a verdict", async () => {
    const llm = scripted(() => {
      throw new LlmError("concurrency_limit", "Plan concurrency limit exceeded (20).", { status: 400, code: "tier_limit_exceeded" });
    });
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 0, sleep: async () => {}, maxRefusalRetries: 1 });
    // One refusal retry for the investigation, one for the no-thinking retry.
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn1", "verify/0/retry", "verify/0/retry"]);
    expect(outcome.results[0]).toMatchObject({ status: "failed", retried: true });
    expect(outcome.notices).toContain("verifier: 1 item(s) without a verdict (1 concurrency limit); never posted inline");
  });

  it("retries without thinking when the investigation thought until the cap, and fails closed when that fails too", async () => {
    const llm = scripted((meta) => (meta.label === "verify/0/turn1" ? reply({ reasoning: "Let me think again…", finishReason: "length" }) : reply({ text: "" })));
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 0 });
    // Reasoning alone is never repaired; the retry runs once.
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/retry"]);
    expect(outcome.results[0]).toMatchObject({ status: "failed", retried: true });
    expect(outcome.results[0]!.error).toMatch(/^length: .*retry: no submit_verdict call/);
    expect(outcome.failedIds).toEqual(["a"]);
    expect(outcome.notices).toContain("verifier: 1 item(s) without a verdict (1 no tool call); never posted inline");
  });

  it("repairs an answer given as prose before retrying", async () => {
    const llm = scripted((meta) =>
      meta.label === "verify/0/turn1" ? reply({ text: "Confirmed: line 4 returns amount without tax." }) : verdict(CONFIRMED),
    );
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(), model: "m", rounds: 0 });
    expect(llm.labels()).toEqual(["verify/0/turn1", "verify/0/turn1/repair"]);
    expect(outcome.results[0]).toMatchObject({ status: "verified", recoveredBy: "repair" });
  });

  it("skips work it has no time for, and reports it", async () => {
    const llm = scripted(() => verdict(CONFIRMED));
    const outcome = await runVerification(pr, [item("a")], { complete: llm.complete, budget: budget(2), model: "m" });
    expect(llm.labels()).toEqual([]);
    expect(outcome.results[0]).toMatchObject({ status: "skipped", code: "budget" });
    expect(outcome.failedIds).toEqual(["a"]);
  });

  it("checks rechecks first, then the most serious drafts, each in its own call", async () => {
    const items = [item("low", { severity: "low" }), item("crit", { severity: "critical" }), { ...item("re"), recheck: { originalLine: 4, line: 4, content: "  return amount + tax(amount);" } }];
    expect(verificationOrder(items)).toEqual([2, 1, 0]);
    const llm = scripted((meta) =>
      meta.label.startsWith("recheck/") ? tools(call("submit_fix_verdict", { verdict: "fixed", deciding_lines: ["src/total.ts:4"], reason: "Line 4 now adds tax." })) : verdict(CONFIRMED),
    );
    const outcome = await runVerification(pr, items, { complete: llm.complete, budget: budget(), model: "m", rounds: 0, concurrency: 1 });
    expect(llm.labels()).toEqual(["recheck/2/turn1", "verify/1/turn1", "verify/0/turn1"]);
    expect(outcome.results.map((r) => r.findingId)).toEqual(["low", "crit", "re"]);
  });

  it("rechecks a posted finding with a closed fix question and lookups", async () => {
    const recheck: VerifyItem = { ...item("prior"), recheck: { originalLine: 4, line: 4, content: "  return amount + tax(amount);" } };
    const llm = scripted((meta) =>
      meta.label === "recheck/0/turn1"
        ? tools(call("read_file", { path: "src/tax.ts" }, "look_1"))
        : tools(call("submit_fix_verdict", { verdict: "fixed", deciding_lines: ["src/total.ts:4"], reason: "Line 4 now adds tax()." })),
    );
    const outcome = await runVerification(pr, [recheck], { complete: llm.complete, budget: budget(), model: "m", rounds: 1, lookups });
    const first = llm.call("recheck/0/turn1")!;
    expect(first.messages[0]).toEqual({ role: "system", content: RECHECK_SYSTEM_PROMPT });
    expect(userOf(first)).toContain("Posted on: src/total.ts:4 (earlier revision)");
    expect(userOf(first)).toContain("Replacement at this head: src/total.ts:4: return amount + tax(amount);");
    expect(first.tools?.map((t) => t.name)).toEqual(["read_file", "search_files", "find_usages", "submit_fix_verdict"]);
    expect(outcome.results[0]).toMatchObject({ kind: "recheck", status: "verified", lookupRounds: 1, fixVerdict: { verdict: "fixed", decidingLines: [{ path: "src/total.ts", line: 4 }] } });
  });
});

describe("verdict parsing", () => {
  it("is strict about the verdict and the rubric of a confirmation", () => {
    expect(parseVerdict(JSON.stringify(CONFIRMED), "src/total.ts")).toMatchObject({ ok: true, value: { verdict: "confirmed", reason: "Line 4 drops the tax." } });
    expect(parseVerdict({ verdict: "probably", reachable: true }, "a.ts")).toMatchObject({ ok: false, error: '"probably" is not a verdict' });
    expect(parseVerdict({ verdict: "confirmed", reachable: true, deciding_lines: ["a.ts:1"] }, "a.ts")).toMatchObject({ ok: false, error: expect.stringContaining("needs reachable") });
    expect(parseVerdict("{ nope", "a.ts")).toMatchObject({ ok: false, malformed: true });
    // Text booleans are accepted; a confirmation that names no deciding line is read as undetermined.
    const weak = parseVerdict({ verdict: "confirmed", reachable: "true", introduced_by_pr: "yes", actionable: true, deciding_lines: [], reason: "x" }, "a.ts");
    expect(weak).toMatchObject({ ok: true, value: { verdict: "undetermined", reachable: true, introducedByPr: true }, warnings: ["confirmed without deciding_lines; read as undetermined"] });
    // A confirmation without a reason is not one either.
    expect(parseVerdict({ ...CONFIRMED, reason: "  " }, "a.ts")).toMatchObject({
      ok: true,
      value: { verdict: "undetermined" },
      warnings: ["confirmed without a reason; read as undetermined"],
    });
    // Missing booleans of other verdicts read as false; a bad corrected severity is ignored.
    expect(parseVerdict({ verdict: "refuted", deciding_lines: "a.ts:3", corrected_severity: "huge" }, "a.ts")).toMatchObject({
      ok: true,
      value: { verdict: "refuted", reachable: false, actionable: false, decidingLines: [{ path: "a.ts", line: 3 }] },
      warnings: ['corrected_severity "huge" ignored'],
    });
  });

  it("normalizes deciding lines", () => {
    const warnings: string[] = [];
    expect(parseDecidingLines(["./src/a.ts:12", "b/src/b.ts:7-9", 5, { path: "c.ts", line: "3" }, "nonsense", "src/a.ts:12"], "src/x.ts", warnings)).toEqual([
      { path: "src/a.ts", line: 12 },
      { path: "src/b.ts", line: 7 },
      { path: "src/x.ts", line: 5 },
      { path: "c.ts", line: 3 },
    ]);
    expect(warnings).toEqual(['deciding line "nonsense" is not path:line']);
    // A column is not the line; a path holding a colon keeps it.
    expect(parseDecidingLines(["src/a.ts:12:5", "src/a:b.ts:7", "`src/c.ts:L3-L4`", "src/d.ts:9:2-11:1"], "x.ts", [])).toEqual([
      { path: "src/a.ts", line: 12 },
      { path: "src/a:b.ts", line: 7 },
      { path: "src/c.ts", line: 3 },
      { path: "src/d.ts", line: 9 },
    ]);
  });

  it("parses fix verdicts", () => {
    expect(parseFixVerdict({ verdict: "not fixed", deciding_lines: ["a.ts:2"], reason: "moved" }, "a.ts")).toMatchObject({ ok: true, value: { verdict: "not_fixed" } });
    expect(parseFixVerdict({ verdict: "dismissed" }, "a.ts")).toMatchObject({ ok: false });
    // `fixed` needs the fixing line and a reason.
    expect(parseFixVerdict({ verdict: "fixed", deciding_lines: [], reason: "guarded" }, "a.ts")).toMatchObject({ ok: true, value: { verdict: "undetermined" } });
    expect(parseFixVerdict({ verdict: "fixed", deciding_lines: ["a.ts:4"], reason: "" }, "a.ts")).toMatchObject({ ok: true, value: { verdict: "undetermined" } });
    expect(parseFixVerdict({ verdict: "fixed", deciding_lines: ["a.ts:4"], reason: "guarded" }, "a.ts")).toMatchObject({ ok: true, value: { verdict: "fixed" } });
  });
});

describe("verifier material", () => {
  it("shows the enclosing symbol only when it reaches beyond the excerpt", () => {
    const body = Array.from({ length: 100 }, (_, i) => `  const v${i} = ${i};`);
    const text = ["export function big(a: number) {", ...body, "  return a;", "}", ""].join("\n");
    const header = enclosingSymbolExcerpt(text, "src/big.ts", 60, undefined, 200);
    expect(header).toMatch(/^function big, lines 1-103: /);
    expect(header.split("\n")).toHaveLength(1);
    const full = enclosingSymbolExcerpt(text, "src/big.ts", 60, undefined, 10);
    expect(full).toContain("  1 | export function big(a: number) {");
    expect(enclosingSymbolExcerpt(null, "src/big.ts", 1, undefined)).toBe("");
  });

  it("picks the instructions and the context blocks that name the file or symbol", () => {
    const pack = [
      "Preamble",
      "## Repository instructions",
      "Money is integer cents.",
      "## Enclosing definitions of changed code",
      "### function `total` — src/total.ts:3-5",
      "body",
      "## Related definitions and call sites",
      "Notes.",
      "### use of `total` — src/checkout.ts:2",
      "export const pay = (n: number) => total(n);",
      "### definition of `other` — src/other.ts:1-2",
      "other definition",
      "## Related tests (not modified by this PR)",
      "### test/other.test.ts (3 lines)",
      "unrelated test",
    ].join("\n");
    const excerpt = contextExcerpt(pack, { path: "src/total.ts", symbol: "total" });
    expect(excerpt).toContain("Money is integer cents.");
    expect(excerpt.indexOf("### use of `total` — src/checkout.ts:2")).toBeLessThan(excerpt.indexOf("other definition"));
    expect(excerpt).not.toContain("unrelated test");
    expect(excerpt).not.toContain("Enclosing definitions");
    // Within the cap, named blocks win.
    const small = contextExcerpt(pack, { path: "src/total.ts", symbol: "total" }, 160);
    expect(small).toContain("Money is integer cents.");
    expect(small).not.toContain("other definition");
  });

  it("recognizes added lines of the diff", () => {
    const [file] = parseUnifiedDiff(["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,2 @@", " keep", "-old", "+new", ""].join("\n"));
    const files = new Map([["a.ts", file!]]);
    expect(isAddedLine(files, "a.ts", 2)).toBe(true);
    expect(isAddedLine(files, "./a.ts", 1)).toBe(false);
    expect(isAddedLine(files, "b.ts", 2)).toBe(false);
  });
});
