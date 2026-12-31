import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { chunkText, scriptAnswer } from "../src/components/chat/preview-chat.ts";
import { headline } from "../src/components/quality/format.ts";
import { BASELINE, CANDIDATE, simulateBacktest } from "../src/components/quality/preview-quality.ts";
import { PREVIEW_SESSION } from "../src/lib/session.ts";
import { isStreaming, targetKey, toChatThread } from "../src/lib/use-chat-data.ts";
import {
  compareArms,
  diffMatrix,
  formatLatency,
  formatPointDelta,
  formatRelativeDelta,
  overallPeerRecall,
  percentile,
  scoreCounts,
  toBacktestRun,
} from "../src/lib/use-quality-data.ts";
import { VIEWS } from "../src/lib/views.ts";
import { LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

function openView(view: "quality" | "chat") {
  window.history.replaceState(null, "", `/#/${view}`);
  return renderApp({ initialSession: PREVIEW_SESSION });
}

/* -------------------------------------------------------------------------------------------------------------------
 * Pure logic
 * ----------------------------------------------------------------------------------------------------------------- */

describe("quality scoring", () => {
  it("computes precision, recall and F1 without dividing by zero", () => {
    expect(scoreCounts(8, 2, 2)).toEqual({ precision: 0.8, recall: 0.8, f1: 0.8000000000000002 });
    expect(scoreCounts(0, 0, 0)).toEqual({ precision: 0, recall: 0, f1: 0 });
    expect(scoreCounts(0, 3, 0)).toEqual({ precision: 0, recall: 0, f1: 0 });
  });

  it("takes nearest-rank percentiles", () => {
    const values = [10, 50, 20, 40, 30, 60, 70, 80, 90, 100];
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 90)).toBe(90);
    expect(percentile([], 50)).toBe(0);
    expect(percentile([7], 90)).toBe(7);
  });

  it("tones deltas by the direction in which each metric improves", () => {
    expect(compareArms(0.7, 0.75, "higher")).toBe("improved");
    expect(compareArms(0.7, 0.65, "higher")).toBe("regressed");
    expect(compareArms(1000, 1200, "lower")).toBe("regressed");
    expect(compareArms(1000, 800, "lower")).toBe("improved");
    expect(compareArms(1000, 1001, "lower")).toBe("flat");
    expect(formatPointDelta(0.7, 0.731)).toBe("+3.1 pp");
    expect(formatPointDelta(0.7, 0.696)).toBe("−0.4 pp");
    expect(formatRelativeDelta(100, 138)).toBe("+38%");
    expect(formatRelativeDelta(0, 0)).toBe("±0%");
    expect(formatLatency(840)).toBe("840ms");
    expect(formatLatency(12_400)).toBe("12.4s");
    expect(formatLatency(125_000)).toBe("2m 05s");
    // Rounding up never leaves the unit it started in.
    expect(formatLatency(999.7)).toBe("1.0s");
    expect(formatLatency(59_960)).toBe("1m 00s");
    expect(formatLatency(119_600)).toBe("2m 00s");
  });

  it("counts matched / new / dropped findings by ground truth", () => {
    const matrix = diffMatrix([
      { kind: "matched", truth: "tp" },
      { kind: "matched", truth: "tp" },
      { kind: "new", truth: "tp" },
      { kind: "new", truth: "fp" },
      { kind: "dropped", truth: "fp" },
    ]);
    expect(matrix).toEqual({ matched: { tp: 2, fp: 0 }, new: { tp: 1, fp: 1 }, dropped: { tp: 0, fp: 1 } });
  });

  it("sums peer recall across sources", () => {
    expect(
      overallPeerRecall([
        { id: "a", label: "a", kind: "bot", issues: 10, recalledByPrunae: 8, prunaeOnly: 0 },
        { id: "b", label: "b", kind: "bugfix", issues: 10, recalledByPrunae: 4, prunaeOnly: 0 },
      ]),
    ).toBe(0.6);
    expect(overallPeerRecall([])).toBeNull();
  });

  it("simulates paired runs deterministically and keeps counts consistent with the diff", () => {
    const options = { id: "bt_t", name: "bt-t", createdAt: 0, configA: BASELINE, configB: CANDIDATE, fixtureKeys: [] };
    const first = simulateBacktest(options).final;
    const again = simulateBacktest(options).final;
    expect(again).toEqual(first);
    expect(first.status).toBe("completed");
    expect(first.progress).toEqual({ done: 8, total: 8 });

    // Each arm's true positives equal the labelled findings it raised in the diff.
    const matrix = diffMatrix(first.diff);
    expect(first.scoreA?.truePositives).toBe(matrix.matched.tp + matrix.dropped.tp);
    expect(first.scoreB?.truePositives).toBe(matrix.matched.tp + matrix.new.tp);
    expect(first.scoreA?.falsePositives).toBe(matrix.matched.fp + matrix.dropped.fp);
    expect(first.scoreB?.falsePositives).toBe(matrix.matched.fp + matrix.new.fp);
    const labelled = first.fixtures.reduce((sum, f) => sum + f.groundTruth, 0);
    expect((first.scoreA?.truePositives ?? 0) + (first.scoreA?.falseNegatives ?? 0)).toBe(labelled);

    // Part-way: only scored fixtures carry arm results; the rest are queued.
    const partial = simulateBacktest(options).at(3);
    expect(partial.status).toBe("running");
    expect(partial.fixtures.filter((f) => f.a !== undefined)).toHaveLength(3);
    expect(simulateBacktest(options).at(0).status).toBe("queued");

    // A fixture subset replays only those PRs.
    const subset = simulateBacktest({ ...options, fixtureKeys: ["fixtures/freecorps/ember/pr-318.tar.zst"] }).final;
    expect(subset.fixtures.map((f) => f.prNumber)).toEqual([318]);
  });

  it("summarizes a comparison in one sentence and maps live docs", () => {
    const { scoreA, scoreB } = simulateBacktest({
      id: "bt_h",
      name: "bt-h",
      createdAt: 0,
      configA: BASELINE,
      configB: CANDIDATE,
      fixtureKeys: [],
    }).final;
    if (!scoreA || !scoreB) throw new Error("expected scores");
    expect(headline(scoreA, scoreB)).toMatch(
      /^(B is better|B is worse|No quality change): F1 .+ pp, p50 latency .+, spend .+\.$/,
    );
    expect(headline(scoreA, scoreA)).toMatch(/^No quality change/);

    const run = toBacktestRun({
      _id: "doc_1",
      name: "bt-1",
      status: "queued",
      createdAt: 1,
      progress: { done: 0, total: 0 },
      configA: BASELINE,
      configB: CANDIDATE,
      fixtures: [],
      diff: [],
    });
    expect(run.id).toBe("doc_1");
    expect("_id" in run).toBe(false);
  });
});

describe("chat helpers", () => {
  it("chunks text losslessly", () => {
    const text = "**Not yet.** One finding blocks\n\n- the merge";
    expect(chunkText(text, 2).join("")).toBe(text);
    expect(chunkText("", 3)).toEqual([""]);
  });

  it("grounds scripted answers in the review's findings", () => {
    const target = { repoFullName: "freecorps/ember", prNumber: 318, prTitle: "fix: resume", reviewId: "r" };
    const finding = {
      id: "f1",
      path: "src/journal.ts",
      line: 40,
      severity: "high" as const,
      category: "correctness",
      confidence: 0.9,
      title: "Cursor read before the fence",
      body: "",
      status: "posted" as const,
    };
    const merge = scriptAnswer("Is this safe to merge?", target, [finding]);
    expect(merge.text).toContain("Not yet.");
    expect(merge.text).toContain("src/journal.ts:40");
    expect(merge.citations.some((c) => c.tool === "get_pr_diff")).toBe(true);
    expect(scriptAnswer("Suggest a fix", target, [finding]).code?.language).toBe("diff");
    expect(scriptAnswer("What tests should I add?", target, []).code?.language).toBe("typescript");
    expect(scriptAnswer("Is it safe to merge?", target, []).text).toContain("**Yes.**");
  });

  it("maps live thread docs and detects streaming", () => {
    const thread = toChatThread({
      _id: "t1",
      repoFullName: "freecorps/prunae",
      prNumber: 1,
      prTitle: "x",
      updatedAt: 1,
      messages: [{ _id: "m1", role: "assistant", text: "", createdAt: 1, status: "streaming" }],
    });
    expect(thread.id).toBe("t1");
    expect(thread.messages[0]?.id).toBe("m1");
    expect(isStreaming(thread)).toBe(true);
    expect(targetKey(thread)).toBe("freecorps/prunae#1");
  });
});

/* -------------------------------------------------------------------------------------------------------------------
 * Navigation
 * ----------------------------------------------------------------------------------------------------------------- */

describe("navigation: quality lab and chat", () => {
  useCleanPage();

  it("lists both views in the sidebar with unique G-shortcuts", async () => {
    renderApp({ initialSession: LIVE_SESSION });
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getAllByRole("button")).toHaveLength(VIEWS.length);
    expect(within(nav).getByRole("button", { name: /Quality Lab/ })).toBeTruthy();
    expect(within(nav).getByRole("button", { name: /Ask @prunae/ })).toBeTruthy();
    const shortcuts = VIEWS.map((v) => v.shortcut);
    expect(new Set(shortcuts).size).toBe(shortcuts.length);
  });

  it("opens the Quality Lab with G Q and the chat with G A", async () => {
    renderApp({ initialSession: PREVIEW_SESSION });
    await screen.findByRole("navigation", { name: "Main" });

    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "q" });
    expect(await screen.findByRole("heading", { level: 1, name: "Quality Lab" })).toBeTruthy();
    expect(window.location.hash).toBe("#/quality");

    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "a" });
    // A cold test run also transforms the lazy Markdown dependencies on first navigation.
    expect(await screen.findByRole("heading", { level: 1, name: "Ask @prunae" }, { timeout: 3000 })).toBeTruthy();
    expect(window.location.hash).toBe("#/chat");
  });

  it("reaches both from the ⌘K palette", async () => {
    renderApp({ initialSession: PREVIEW_SESSION });
    await screen.findByRole("navigation", { name: "Main" });
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("option", { name: /Quality Lab/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Quality Lab" })).toBeTruthy();
  });
});

/* -------------------------------------------------------------------------------------------------------------------
 * Quality Lab view
 * ----------------------------------------------------------------------------------------------------------------- */

describe("quality lab view", () => {
  useCleanPage();

  it("shows the latest paired run's scorecard, diff matrix and R2 fixtures", async () => {
    openView("quality");
    const runs = await screen.findByRole("list", { name: "Backtest runs" });
    expect(within(runs).getAllByRole("button")).toHaveLength(3);
    expect(within(runs).getAllByRole("button")[0]?.getAttribute("aria-current")).toBe("true");

    const scorecard = screen.getByRole("table", { name: "Paired scorecard" });
    for (const metric of ["Precision", "Recall", "F1", "Latency p50", "Latency p90", "Spend", "Plan credits"]) {
      expect(within(scorecard).getByRole("rowheader", { name: new RegExp(`^${metric}`) })).toBeTruthy();
    }
    // Higher reasoning effort costs more and takes longer: those deltas read as regressions.
    expect(within(scorecard).getByTestId("delta-usd").dataset.verdict).toBe("regressed");
    expect(within(scorecard).getByTestId("delta-p50").dataset.verdict).toBe("regressed");
    expect(screen.getByTestId("backtest-headline").textContent).toMatch(/F1 .+ pp/);

    const fixtures = screen.getByRole("table", { name: "R2 fixtures" });
    expect(within(fixtures).getAllByRole("rowheader")).toHaveLength(8);
    expect(within(fixtures).getByText("fixtures/freecorps/ember/pr-318.tar.zst")).toBeTruthy();
  });

  it("filters diffed findings from the matrix", async () => {
    openView("quality");
    const matrix = await screen.findByRole("table", { name: "Findings diff matrix" });
    const list = () => screen.getByRole("list", { name: "Diffed findings" });
    const total = within(list()).getAllByRole("listitem").length;

    const cell = within(matrix).getByRole("button", { name: /^Matched, True positive: \d+$/ });
    const count = Number(cell.getAttribute("aria-label")?.split(": ")[1]);
    expect(count).toBeGreaterThan(0);
    fireEvent.click(cell);
    expect(cell.getAttribute("aria-pressed")).toBe("true");
    expect(within(list()).getAllByRole("listitem")).toHaveLength(count);

    fireEvent.click(screen.getByRole("button", { name: /Clear filter/ }));
    expect(within(list()).getAllByRole("listitem")).toHaveLength(total);
  });

  it("selects older runs and shows a failed run's error", async () => {
    openView("quality");
    const runs = await screen.findByRole("list", { name: "Backtest runs" });
    fireEvent.click(within(runs).getByRole("button", { name: /bt-0140/ }));
    expect(screen.getByRole("region", { name: "Backtest bt-0140" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Fixture bundle missing in R2");
    expect(screen.getByText(/5 of 8 fixtures scored/)).toBeTruthy();
  });

  it("starts a paired backtest from the dialog with ⌘↵ and streams it to completion", async () => {
    openView("quality");
    fireEvent.click(await screen.findByRole("button", { name: "New backtest" }));
    const dialog = await screen.findByRole("dialog", { name: "New paired backtest" });
    expect(within(dialog).getByTestId("fixture-summary").textContent).toMatch(/^8\/8 PRs/);

    // Identical arms are refused before calling the API.
    fireEvent.click(within(dialog).getByRole("button", { name: "Select none" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Start backtest" }));
    expect(within(dialog).getByRole("alert").textContent).toBe("Pick at least one fixture to replay.");
    // "Select all" / "Select none" act on what the search shows and keep the rest of the selection.
    const fixtureSearch = within(dialog).getByRole("searchbox", { name: "Search fixtures" });
    fireEvent.change(fixtureSearch, { target: { value: "ember#318" } });
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    expect(within(dialog).getByTestId("fixture-summary").textContent).toMatch(/^1\/8 PRs/);
    // Escape clears the search and leaves the dialog open.
    fireEvent.keyDown(fixtureSearch, { key: "Escape" });
    expect((fixtureSearch as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("dialog", { name: "New paired backtest" })).toBe(dialog);
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(8);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /prunae#131/ }));
    expect(within(dialog).getByTestId("fixture-summary").textContent).toMatch(/^2\/8 PRs · 7 labelled issues/);

    const reasoningB = within(dialog).getByRole("group", { name: "Arm B reasoning effort" });
    fireEvent.click(within(reasoningB).getByRole("button", { name: "medium" }));
    const prompt = within(dialog).getAllByLabelText("Prompt revision")[1] as HTMLInputElement;
    fireEvent.change(prompt, { target: { value: "prompts@2026.11" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Start backtest" }));
    expect(within(dialog).getByRole("alert").textContent).toMatch(/A and B are identical/);

    fireEvent.click(within(reasoningB).getByRole("button", { name: "high" }));
    fireEvent.keyDown(prompt, { key: "Enter", metaKey: true });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const detail = screen.getByRole("region", { name: "Backtest bt-0143" });
    expect(within(detail).getByRole("progressbar", { name: "Fixtures scored" })).toBeTruthy();
    expect(within(screen.getByRole("list", { name: "Backtest runs" })).getAllByRole("button")).toHaveLength(4);

    await waitFor(
      () =>
        expect(within(screen.getByRole("region", { name: "Backtest bt-0143" })).getByText("Completed")).toBeTruthy(),
      { timeout: 3000 },
    );
    const fixtures = screen.getByRole("table", { name: "R2 fixtures" });
    expect(within(fixtures).getAllByRole("rowheader")).toHaveLength(2);
    expect(screen.getByRole("table", { name: "Paired scorecard" })).toBeTruthy();
  });

  it("records a confirmed correction, then archives and deletes it", async () => {
    openView("quality");
    fireEvent.click(await screen.findByRole("button", { name: "Regressions" }));
    fireEvent.click(screen.getByRole("button", { name: "Record the correction of ember#212 in 4be1c09" }));
    const dialog = await screen.findByRole("dialog", { name: "Record a regression" });
    const added = await within(dialog).findByRole("radio", { name: /Protection added/ });

    // A block and a description are required.
    const save = within(dialog).getByRole("button", { name: "Record regression" });
    fireEvent.click(save);
    expect(within(dialog).getByRole("alert").textContent).toBe("Pick the block that corrected the bug.");
    fireEvent.click(added);
    fireEvent.click(save);
    expect(within(dialog).getByRole("alert").textContent).toBe("Describe when the bug shows up.");
    const condition = "Two webhooks for the same order charge the card twice.";
    fireEvent.change(within(dialog).getByLabelText("When does the bug show up?"), { target: { value: condition } });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: /Record the correction/ })).toBeNull();

    const memories = () => within(screen.getByRole("list", { name: "Regression memories" })).getAllByRole("listitem");
    expect(memories()).toHaveLength(2);
    expect(memories()[0]?.textContent).toContain(condition);
    expect(memories()[0]?.textContent).toContain("+     if (!(await this.lock(order.id))) return;");
    expect(within(memories()[0] as HTMLElement).queryByRole("button", { name: "Delete memory" })).toBeNull();
    fireEvent.click(within(memories()[0] as HTMLElement).getByRole("button", { name: "Archive memory" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete memory" }));
    await waitFor(() => expect(memories()).toHaveLength(1));
  });

  it("dismisses a correction that was not a bug", async () => {
    openView("quality");
    fireEvent.click(await screen.findByRole("button", { name: "Regressions" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss the correction of ember#212 in 4be1c09" }));
    expect(await screen.findByText(/Nothing waiting/)).toBeTruthy();
  });

  it("re-runs a finished comparison in one click", async () => {
    openView("quality");
    fireEvent.click(await screen.findByRole("button", { name: "Re-run" }));
    expect(await screen.findByRole("region", { name: "Backtest bt-0143" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Re-run" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows the peer-recall scorecard and sends proposals to Rules", async () => {
    openView("quality");
    fireEvent.click(await screen.findByRole("button", { name: /Peer recall/ }));

    expect(screen.getByTestId("stat-peer-recall").textContent).toContain("73 of 95 issues");
    expect(screen.getByTestId("stat-peer-recall").textContent).toContain("76.8%");
    expect(screen.getByTestId("stat-prunae-only").textContent).toContain("49");
    expect(screen.getByTestId("stat-proposals").textContent).toContain("2");

    const sources = screen.getByRole("table", { name: "Peer recall by source" });
    expect(
      within(sources)
        .getAllByRole("rowheader")
        .map((r) => r.textContent),
    ).toEqual(["peer-alpha[bot]", "peer-beta[bot]", "Post-merge bugfixes"]);
    expect(
      within(screen.getByRole("region", { name: "Positive rule proposals" })).getAllByRole("listitem"),
    ).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: /Review in Rules/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Rules" })).toBeTruthy();
  });
});

/* -------------------------------------------------------------------------------------------------------------------
 * Chat playground
 * ----------------------------------------------------------------------------------------------------------------- */

describe("@prunae chat playground", () => {
  useCleanPage();

  it("opens the most recent thread with its reasoning and cited lookups", async () => {
    openView("chat");
    const threads = await screen.findByRole("list", { name: "Conversations" });
    expect(within(threads).getAllByRole("button")).toHaveLength(1);
    expect(within(threads).getByRole("button").getAttribute("aria-current")).toBe("true");

    const log = screen.getByRole("log");
    expect(within(log).getByText("@prunae why is the journal cursor finding marked proven?")).toBeTruthy();
    expect(within(log).getByRole("button", { name: /Thought for 4s/ })).toBeTruthy();
    fireEvent.click(within(log).getByRole("button", { name: /2 lookups cited/ }));
    const source = await within(log).findByRole("link", { name: /journal\.ts:40–72/ });
    expect(source.getAttribute("href")).toBe(
      "https://github.com/freecorps/ember/blob/HEAD/packages/workflows/src/journal.ts#L40",
    );
  });

  it("sends with ⌘↵, streams reasoning then the answer, and cites the lookups", async () => {
    openView("chat");
    const input = (await screen.findByLabelText("Message @prunae")) as HTMLTextAreaElement;
    const send = screen.getByRole("button", { name: "Send message" });
    expect(send.hasAttribute("disabled")).toBe(true);

    fireEvent.change(input, { target: { value: "Is this safe to merge?" } });
    // Plain Enter is a newline, not a send.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("Is this safe to merge?");
    fireEvent.keyDown(input, { key: "Enter", metaKey: true });

    await waitFor(() => expect(input.value).toBe(""));
    const log = screen.getByRole("log");
    expect(within(log).getByText("Is this safe to merge?")).toBeTruthy();
    // While it answers: Stop replaces Send and suggestions step aside.
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "What tests should I add?" })).toBeNull();

    await waitFor(() => expect(screen.queryByRole("button", { name: "Stop" })).toBeNull(), { timeout: 4000 });
    const answers = within(log).getAllByLabelText("@prunae");
    const answer = answers.at(-1) as HTMLElement;
    expect(answer.dataset.status).toBe("done");
    expect(answer.textContent).toContain("Not yet.");
    expect(within(answer).getByRole("button", { name: /lookups? cited/ })).toBeTruthy();
    expect(within(answer).getByRole("button", { name: /Thought for/ })).toBeTruthy();
  });

  it("starts a new thread from a suggestion and can stop a streaming answer", async () => {
    openView("chat");
    await screen.findByRole("list", { name: "Conversations" });
    // Switch to a PR without a conversation: the empty state invites a first question.
    fireEvent.click(screen.getAllByRole("combobox", { name: "Pull request" })[0] as HTMLElement);
    fireEvent.click(await screen.findByRole("option", { name: /ember#315/ }));
    expect(await screen.findByRole("heading", { name: "Ask about #315" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Walk me through this PR" }));
    const threads = await screen.findByRole("list", { name: "Conversations" });
    await waitFor(() => expect(within(threads).getAllByRole("button")).toHaveLength(2));
    expect(within(threads).getAllByRole("button")[0]?.textContent).toContain("ember#315");

    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    const answer = within(screen.getByRole("log")).getAllByLabelText("@prunae").at(-1) as HTMLElement;
    expect(answer.dataset.status).toBe("error");
    expect(answer.textContent).toContain("Stopped.");
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
  });
});
