import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import * as reviewsData from "../src/lib/use-reviews-data.ts";
import { PREVIEW_SESSION } from "../src/lib/session.ts";
import { LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

// Shiki's WASM engine does not load under happy-dom: highlight as plain, escaped HTML so `CodeBlock` still renders.
vi.mock("shiki", () => ({
  codeToHtml: async (code: string) =>
    `<pre><code>${code.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</code></pre>`,
}));

const sourceIndicator = (label: "Live" | "Preview") =>
  screen.getAllByText(label).find((el) => el.closest('[title="Data source"]'));

function openView(view: "reviews" | "repositories") {
  window.history.replaceState(null, "", `/#/${view}`);
  return renderApp({ initialSession: PREVIEW_SESSION });
}

const list = () => screen.getByRole("list", { name: "Reviews" });
const rows = () => within(list()).getAllByRole("button");
const detail = () => screen.getByRole("region", { name: "Review detail" });
const detailTitle = () => within(detail()).getByRole("heading", { level: 2 }).textContent ?? "";
const row = (pr: number) => within(list()).getByRole("button", { name: new RegExp(`^#${pr} `) });
const filter = (label: string) =>
  within(screen.getByRole("group", { name: "Filter reviews" })).getByRole("button", { name: new RegExp(`^${label}`) });

describe("reviews view", () => {
  useCleanPage();

  it("lists reviews with repo, trigger, live status, coverage, duration and cost", async () => {
    openView("reviews");

    expect(await screen.findByRole("heading", { level: 1, name: "Reviews" })).toBeTruthy();
    expect(rows()).toHaveLength(7);

    const live = row(142);
    expect(live.textContent).toContain("freecorps/prunae");
    expect(live.textContent).toContain("lin-park");
    expect(live.textContent).toContain("synchronize");
    expect(live.textContent).toContain("Reviewing");
    expect(live.textContent).toContain("7/14");
    expect(live.textContent).toContain("$0.03 · 0.008 cr");

    const blocked = row(318);
    expect(blocked.textContent).toContain("Changes requested");
    expect(blocked.textContent).toContain("2m 14s");
    expect(blocked.textContent).toContain("$0.04 · 0.011 cr");
    expect(row(315).textContent).toContain("Partial");
    expect(row(44).textContent).toContain("Critiquing");
    expect(sourceIndicator("Preview")).toBeTruthy();
  });

  it("filters by live status and verdict", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });

    fireEvent.click(filter("Running"));
    expect(filter("Running").getAttribute("aria-pressed")).toBe("true");
    expect(rows().map((r) => r.getAttribute("aria-label"))).toEqual([
      expect.stringMatching(/^#142 /),
      expect.stringMatching(/^#44 /),
    ]);

    fireEvent.click(filter("Changes requested"));
    expect(rows()).toHaveLength(1);
    expect(row(318)).toBeTruthy();

    fireEvent.click(filter("Partial"));
    expect(rows()).toHaveLength(1);
    expect(row(315)).toBeTruthy();
    // The selection follows the filter.
    expect(detailTitle()).toContain("batch subscription diffs");

    fireEvent.click(filter("Approved"));
    expect(rows()).toHaveLength(1);
    expect(row(139)).toBeTruthy();

    // ←/→ switch filters from the keyboard.
    fireEvent.keyDown(filter("Approved"), { key: "ArrowLeft" });
    expect(filter("Partial").getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(filter("All"));
    expect(rows()).toHaveLength(7);
  });

  it("switches the selected review by click and with j / k", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });

    expect(detailTitle()).toContain("stream part progress");
    expect(row(142).getAttribute("aria-current")).toBe("true");

    fireEvent.click(row(318));
    expect(detailTitle()).toContain("resume step after DO eviction");
    expect(row(318).getAttribute("aria-current")).toBe("true");

    fireEvent.keyDown(document.body, { key: "j" });
    expect(detailTitle()).toContain("batch subscription diffs");
    fireEvent.keyDown(document.body, { key: "j" });
    expect(detailTitle()).toContain("the review pipeline");
    fireEvent.keyDown(document.body, { key: "k" });
    fireEvent.keyDown(document.body, { key: "k" });
    expect(detailTitle()).toContain("resume step after DO eviction");

    // Enter moves focus into the detail, Esc returns it to the selected row.
    row(318).focus();
    fireEvent.keyDown(row(318), { key: "Enter" });
    expect(document.activeElement).toBe(detail());
    fireEvent.keyDown(detail(), { key: "Escape" });
    expect(document.activeElement).toBe(row(318));
  });

  it("renders the live stage timeline with hedged and degraded part badges", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });

    const stages = within(detail()).getByRole("list", { name: "Pipeline stages" });
    expect(within(stages).getByLabelText("Prepare: done")).toBeTruthy();
    expect(within(stages).getByLabelText("Parts: active")).toBeTruthy();
    expect(within(stages).getByLabelText("Critique: pending")).toBeTruthy();
    expect(within(stages).getByLabelText("Publish: pending")).toBeTruthy();
    expect(stages.textContent).toContain("2/4 parts");

    const parts = within(detail()).getByRole("list", { name: "Review parts" });
    const part2 = within(parts).getByRole("article", { name: "Part 2" });
    expect(part2.textContent).toContain("hedged");
    expect(part2.textContent).toContain("lookups2");
    const part3 = within(parts).getByRole("article", { name: "Part 3" });
    expect(part3.getAttribute("data-status")).toBe("running");
    // The running part's trail is open: Turn 1 → lookups → Turn 2.
    expect(part3.textContent).toContain("Turn 1 · draft");
    expect(part3.textContent).toContain("read_file");
    expect(within(parts).getByRole("article", { name: "Part 4" }).textContent).toContain("Queued");

    fireEvent.click(row(315));
    const degraded = within(detail()).getByRole("article", { name: "Part 2" });
    expect(degraded.textContent).toContain("degraded");
    expect(degraded.textContent).toContain("hedged");
    expect(degraded.textContent).toContain("Done · fallback");
    expect(within(detail()).getByRole("article", { name: "Part 4" }).textContent).toContain("Left out");
    expect(within(detail()).getByLabelText("Publish: done")).toBeTruthy();
  });

  it("groups findings by severity, expands the snippet and sends feedback with a toast", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });
    fireEvent.click(row(318));

    const critical = within(detail()).getByRole("region", { name: "Critical findings" });
    expect(within(detail()).getByRole("region", { name: "High findings" })).toBeTruthy();
    expect(within(detail()).getByRole("region", { name: "Medium findings" })).toBeTruthy();
    expect(within(detail()).queryByRole("region", { name: "Info findings" })).toBeNull();
    expect(detail().textContent).toContain("1 draft dropped in self-critique");

    const trigger = within(critical).getByRole("button", { name: /Journal cursor is read before the eviction fence/ });
    expect(trigger.textContent).toContain("packages/workflows/src/journal.ts:212–219");
    expect(trigger.textContent).toContain("+1 more");
    expect(trigger.textContent).toContain("proven");

    fireEvent.click(trigger);
    expect(critical.textContent).toContain("packages/workflows/src/journal.ts · L210");
    expect(critical.textContent).toContain("Suggested change");
    // The snippet and the committable suggestion render through AI Elements' CodeBlock.
    await waitFor(() =>
      expect(critical.textContent).toContain("const cursor = journal.cursor; // read before the fence"),
    );
    expect(critical.textContent).toContain("await ctx.loadJournal(id);");
    expect(critical.textContent).toContain("Also at");
    expect(critical.textContent).toContain("packages/workflows/src/replay.ts:88");
    const github = within(critical).getByRole("link", { name: "View on GitHub" });
    expect(github.getAttribute("href")).toBe("https://github.com/freecorps/ember/pull/318#discussion_r1884120311");

    fireEvent.click(within(critical).getByRole("button", { name: "Helpful" }));
    expect(await screen.findByText("Marked helpful")).toBeTruthy();

    fireEvent.click(within(critical).getByRole("button", { name: "Dismiss" }));
    expect(await screen.findByText("Finding dismissed")).toBeTruthy();
    await waitFor(() => expect(critical.textContent).toContain("Dismissed"));
  });

  it("opens the diagnostics sheet with skipped files, stage notices, tokens and the trace key", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });
    fireEvent.click(row(315));
    fireEvent.click(within(detail()).getByRole("button", { name: "Diagnostics" }));

    const sheet = await screen.findByRole("dialog", { name: "Diagnostics" });
    const skipped = within(sheet).getByRole("region", { name: "Skipped files" });
    expect(skipped.textContent).toContain("pnpm-lock.yaml");
    expect(skipped.textContent).toContain("lockfile");
    expect(skipped.textContent).toContain("generated file");

    const notices = within(sheet).getByRole("region", { name: "Stage notices" });
    expect(notices.textContent).toContain("stage_left_out");
    expect(notices.textContent).toContain("Part 4 left out");

    const tokens = within(sheet).getByLabelText("Token breakdown");
    expect(tokens.textContent).toContain("Input164,020");
    expect(tokens.textContent).toContain("Cached98,300");
    expect(tokens.textContent).toContain("Output18,744");
    expect(tokens.textContent).toContain("Reasoning21,610");
    expect(sheet.textContent).toContain("traces/org_freecorps/rev_ember_315/41b9d0c.jsonl");
    expect(within(sheet).getByRole("button", { name: "Copy key" })).toBeTruthy();

    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Diagnostics" })).toBeNull());
  });

  it("shows an honest empty state for a live session without realtime data", async () => {
    window.history.replaceState(null, "", "/#/reviews");
    renderApp({ initialSession: LIVE_SESSION });

    expect(await screen.findByText(/No reviews yet/)).toBeTruthy();
    expect(sourceIndicator("Live")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Reviews" })).toBeNull();
  });
});

describe("repositories view", () => {
  useCleanPage();

  it("follows the repository snapshot through rejection, delayed confirmation and later edits", async () => {
    let finish!: (ok: boolean) => void;
    const save = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const useData = reviewsData.useReviewsData;
    // Drive the repository snapshot independently of the mutation response.
    let publish!: (seconds: number) => Promise<boolean>;
    vi.spyOn(reviewsData, "useReviewsData").mockImplementation(() => {
      const data = useData();
      publish = (timeBudgetSeconds) => data.updateReviewSettings([{ repoId: "repo_ember", timeBudgetSeconds }]);
      return { ...data, updateReviewSettings: save };
    });
    openView("repositories");
    const budget = (await screen.findByRole("combobox", {
      name: "Review budget for freecorps/ember",
    })) as HTMLSelectElement;
    fireEvent.change(budget, { target: { value: "600" } });
    expect(save).toHaveBeenCalledWith([{ repoId: "repo_ember", timeBudgetSeconds: 600 }]);
    await act(async () => {
      await publish(600);
    });
    expect(budget.value).toBe("600");
    expect(budget.disabled).toBe(true);
    await act(async () => {
      await publish(300);
      finish(false);
    });
    await waitFor(() => expect(budget.value).toBe("300"));
    expect(budget.disabled).toBe(false);
    expect(await screen.findByText("Couldn't save the review budget for freecorps/ember")).toBeTruthy();
    fireEvent.change(budget, { target: { value: "900" } });
    finish(true);
    await waitFor(() => expect(budget.disabled).toBe(false));
    // A successful response alone must never pin a local selection over the current snapshot.
    expect(budget.value).toBe("300");
    await act(async () => {
      await publish(900);
    });
    expect(budget.value).toBe("900");
    await act(async () => {
      await publish(120);
    });
    expect(budget.value).toBe("120");
  });

  it("toggles auto-review and jumps to a repository's reviews", async () => {
    openView("repositories");
    expect(await screen.findByRole("heading", { level: 1, name: "Repositories" })).toBeTruthy();

    const infra = screen.getByRole("switch", { name: "Auto-review freecorps/infra" });
    expect(infra.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(infra);
    await waitFor(() => expect(infra.getAttribute("aria-checked")).toBe("true"));
    expect(await screen.findByText("Auto-review on for freecorps/infra")).toBeTruthy();

    const legacy = screen.getByRole("switch", { name: "Auto-review freecorps/legacy-site" });
    expect(legacy.hasAttribute("disabled")).toBe(true);

    const emberRow = screen.getByRole("row", { name: /freecorps\/ember/ });
    expect(emberRow.textContent).toContain("main");
    const budget = () =>
      screen.getByRole("combobox", { name: "Review budget for freecorps/ember" }) as HTMLSelectElement;
    expect(budget().value).toBe("300");
    fireEvent.change(budget(), { target: { value: "600" } });
    await waitFor(() => expect(budget().value).toBe("600"));
    expect(
      screen.getByRole("combobox", { name: "Review budget for freecorps/legacy-site" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(emberRow.textContent).toContain("Changes requested");

    fireEvent.click(screen.getByRole("button", { name: "Show reviews for freecorps/ember" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Reviews" })).toBeTruthy();
    expect(rows()).toHaveLength(3);
    expect(rows().every((r) => r.getAttribute("aria-label")?.includes("freecorps/ember"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Clear repository filter freecorps/ember" }));
    expect(rows()).toHaveLength(7);
  });
});
