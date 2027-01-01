import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { dropExplanation } from "../src/components/reviews/format.ts";
import { FindingsInspector } from "../src/components/reviews/findings-inspector.tsx";
import { createPreviewState } from "../src/components/reviews/preview-fixtures.ts";
import * as reviewsData from "../src/lib/use-reviews-data.ts";
import { PREVIEW_SESSION } from "../src/lib/session.ts";
import { LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

// Shiki's WASM engine does not load under happy-dom: highlight as plain, escaped HTML so `CodeBlock` still renders.
vi.mock("@/lib/highlighter", () => ({
  codeToHtml: async (code: string) =>
    `<pre><code>${code.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</code></pre>`,
}));

function openView(view: "reviews" | "repositories") {
  window.history.replaceState(null, "", `/#/${view}`);
  return renderApp({ initialSession: PREVIEW_SESSION });
}

/** Opens a repository's review-budget select and picks an option by its label. */
async function pickBudget(trigger: HTMLElement, label: string) {
  // A disabled trigger swallows the click; fail here rather than as a missing option later.
  expect(trigger.hasAttribute("disabled")).toBe(false);
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole("option", { name: label }));
}

const list = () => screen.getByRole("list", { name: "Reviews" });
const rows = () => within(list()).getAllByRole("button");
const detail = () => screen.getByRole("region", { name: "Review detail" });
const detailTitle = () => within(detail()).getByRole("heading", { level: 2 }).textContent ?? "";
const row = (pr: number) => within(list()).getByRole("button", { name: new RegExp(`^#${pr} `) });
const detailTab = (name: "Findings" | "Pipeline" | "Diagnostics") =>
  within(screen.getByRole("group", { name: "Review sections" })).getByRole("button", { name: new RegExp(`^${name}`) });
const filter = (label: string) =>
  within(screen.getByRole("group", { name: "Filter reviews" })).getByRole("button", { name: new RegExp(`^${label}`) });

describe("reviews view", () => {
  useCleanPage();

  it("renders a verifier drop with dismissal feedback in just the dropped section", () => {
    const review = createPreviewState(Date.now()).details.rev_ember_318!;
    const draft = review.findings.find((f) => f.critiqueGrade === "dismissed")!;
    const findings = [
      { ...draft, status: "dismissed" as const, feedback: "dismiss" as const, publication: "summary" as const },
    ];
    render(<FindingsInspector detail={{ ...review, findings }} onFeedback={async () => true} />);
    expect(screen.queryByRole("region", { name: "Dismissed findings" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "1 draft dropped by the verifier" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("restores the repository filter after a reload and remembers clearing it", async () => {
    const first = openView("reviews");
    fireEvent.click(await screen.findByRole("combobox", { name: "Filter by repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "freecorps/ember" }));
    first.unmount();

    const reloaded = renderApp({ initialSession: PREVIEW_SESSION });
    const clear = await screen.findByRole("button", { name: "Clear repository filter freecorps/ember" });
    expect(rows()).toHaveLength(3);
    fireEvent.click(clear);
    reloaded.unmount();

    renderApp({ initialSession: PREVIEW_SESSION });
    expect(await screen.findByText("All repositories")).toBeTruthy();
    expect(rows()).toHaveLength(7);
  });

  it("keeps a new repository selection on reload after opening a different review by link", async () => {
    window.history.replaceState(null, "", "/#/reviews?review=rev_ember_312");
    const first = renderApp({ initialSession: PREVIEW_SESSION });
    fireEvent.click(await screen.findByRole("combobox", { name: "Filter by repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "freecorps/infra" }));
    first.unmount();

    renderApp({ initialSession: PREVIEW_SESSION });
    expect(await screen.findByText("No reviews yet for freecorps/infra.")).toBeTruthy();
  });

  it.each(["freecorps/ember", "freecorps/infra"])(
    "waits for a pending review link before deciding whether it matches %s",
    async (repo) => {
      const useData = reviewsData.useReviewsData;
      const delayed = vi.spyOn(reviewsData, "useReviewsData").mockImplementation(() => ({
        ...useData(),
        reviews: [],
      }));
      const delayedDetail = vi.spyOn(reviewsData, "useReviewDetail").mockReturnValue(undefined);
      const hash = "#/reviews?review=rev_ember_312";
      window.history.replaceState(null, "", hash);
      const first = renderApp({ initialSession: PREVIEW_SESSION });
      fireEvent.click(await screen.findByRole("combobox", { name: "Filter by repository" }));
      fireEvent.click(await screen.findByRole("option", { name: repo }));
      expect(window.location.hash).toBe(hash);
      first.unmount();
      delayed.mockRestore();
      delayedDetail.mockRestore();

      renderApp({ initialSession: PREVIEW_SESSION });
      expect(await screen.findByRole("button", { name: `Clear repository filter ${repo}` })).toBeTruthy();
      if (repo === "freecorps/ember") {
        await waitFor(() => expect(detailTitle()).toContain("move fixtures to R2-backed snapshots"));
        expect(window.location.hash).toBe(hash);
      } else {
        expect(window.location.hash).toBe("#/reviews");
        expect(screen.getByText("No reviews yet for freecorps/infra.")).toBeTruthy();
      }
    },
  );

  it("clears the repository filter when switching organizations", async () => {
    openView("reviews");
    fireEvent.click(await screen.findByRole("combobox", { name: "Filter by repository" }));
    fireEvent.click(screen.getByRole("option", { name: "freecorps/infra" }));
    expect(screen.getByText("No reviews yet for freecorps/infra.")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("button", { name: /Organization: FreeCorps/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Acme Robotics/ }));
    expect(await screen.findByText("All repositories")).toBeTruthy();
    expect(rows()).toHaveLength(7);
  });

  it("lists connected repositories without reviews and lets the user clear an empty selection", async () => {
    openView("reviews");
    fireEvent.click(await screen.findByRole("combobox", { name: "Filter by repository" }));
    expect(screen.getByRole("option", { name: "freecorps/legacy-site" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "freecorps/infra" }));
    expect(screen.getByText("No reviews yet for freecorps/infra.")).toBeTruthy();
    expect(filter("All").textContent).toContain("0");
    fireEvent.click(screen.getByRole("button", { name: "Clear repository filter freecorps/infra" }));
    expect(rows()).toHaveLength(7);
  });

  it("combines the repository picker with status and text filters", async () => {
    openView("reviews");
    fireEvent.click(await screen.findByRole("combobox", { name: "Filter by repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "freecorps/ember" }));
    expect(rows()).toHaveLength(3);
    expect(detailTitle()).toBeTruthy();
    expect(filter("All").textContent).toContain("3");
    fireEvent.click(filter("Partial"));
    expect(rows()).toEqual([row(315)]);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "#142" } });
    expect(screen.getByText("No reviews match this filter.")).toBeTruthy();
    fireEvent.click(filter("All"));
    expect(screen.queryByRole("list", { name: "Reviews" })).toBeNull();
    fireEvent.click(screen.getByRole("combobox", { name: "Filter by repository" }));
    fireEvent.click(await screen.findByRole("option", { name: "All repositories" }));
    expect(rows()).toEqual([row(142)]);
  });

  it("lists reviews as two-line rows: status glyph, title, repo, author, trigger, duration and cost", async () => {
    openView("reviews");

    // Full-bleed inbox: no page heading, filters live in the top bar.
    await screen.findByRole("list", { name: "Reviews" });
    expect(screen.queryByRole("heading", { level: 1, name: "Reviews" })).toBeNull();
    expect(screen.getByRole("group", { name: "Filter reviews" }).closest("main")).toBeNull();
    expect(rows()).toHaveLength(7);

    const live = row(142);
    expect(live.textContent).toContain("prunae");
    expect(live.textContent).toContain("lin-park");
    expect(live.textContent).toContain("Reviewing");
    expect(live.textContent).toContain("7/14");
    expect(live.textContent).toContain("live");

    const blocked = row(318);
    expect(blocked.textContent).toContain("Changes requested");
    expect(blocked.textContent).toContain("opened");
    expect(blocked.textContent).toContain("2m 14s");
    expect(blocked.textContent).toContain("$0.04");
    // Plan credits stay out of the row (tooltip and detail only).
    expect(blocked.textContent).not.toContain(" cr");
    expect(row(315).textContent).toContain("Partial");
    expect(row(44).textContent).toContain("Critiquing");
    // A failed review shows why, in place of the meta line.
    expect(row(312).textContent).toContain("Failed");
  });

  it("searches the grouped list and clears the query with Escape", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });
    expect(rows().slice(0, 2)).toEqual([row(142), row(44)]);
    fireEvent.keyDown(document.body, { key: "/" });
    const input = screen.getByRole("searchbox", { name: "Search reviews" });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "#139" } });
    expect(rows()).toHaveLength(1);
    expect(detailTitle()).toContain("the review pipeline");
    expect(detail().textContent).toContain("No changes requested.");
    fireEvent.change(input, { target: { value: "LIN-PARK" } });
    expect(row(142)).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(rows()).toHaveLength(7);
  });

  it("opens the detail on small screens and returns to the list", async () => {
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      matchMedia(query === "(min-width: 960px)" ? "(min-width: 9999px)" : query),
    );
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });
    expect(screen.queryByRole("region", { name: "Review detail" })).toBeNull();
    fireEvent.click(row(139));
    const back = await screen.findByRole("button", { name: "Back to reviews" });
    expect(detailTitle()).toContain("the review pipeline");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(back);
    expect(dialog.getAttribute("data-state")).toBe("closed");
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

    fireEvent.click(filter("No issues"));
    expect(rows()).toHaveLength(1);
    expect(row(139)).toBeTruthy();

    // ←/→ switch filters from the keyboard.
    fireEvent.keyDown(filter("No issues"), { key: "ArrowLeft" });
    expect(filter("Partial").getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(filter("All"));
    expect(rows()).toHaveLength(7);
  });

  it("switches the selected review by click and with j / k", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });

    expect(detailTitle()).toContain("stream part progress");
    expect(row(142).getAttribute("aria-current")).toBe("true");

    detail().scrollTop = 400;
    fireEvent.click(row(318));
    expect(detail().scrollTop).toBe(0);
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

  it("opens a running review on the vertical pipeline with nested part rows", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });

    // Running, nothing to read yet: the detail opens on the pipeline.
    expect(detailTab("Pipeline").getAttribute("aria-pressed")).toBe("true");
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
    // A finished review opens on its findings; picking a tab sticks while moving through reviews.
    expect(detailTab("Findings").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(detailTab("Pipeline"));
    const degraded = within(detail()).getByRole("article", { name: "Part 2" });
    expect(degraded.textContent).toContain("degraded");
    expect(degraded.textContent).toContain("hedged");
    expect(degraded.textContent).toContain("Done · fallback");
    expect(within(detail()).getByRole("article", { name: "Part 4" }).textContent).toContain("Left out");
    expect(within(detail()).getByLabelText("Publish: done")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "j" });
    expect(detailTab("Pipeline").getAttribute("aria-pressed")).toBe("true");
  });

  it("groups findings by severity, expands the snippet and sends feedback with a toast", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });
    fireEvent.click(row(318));

    const critical = within(detail()).getByRole("region", { name: "Critical findings" });
    expect(within(detail()).getByRole("region", { name: "High findings" })).toBeTruthy();
    expect(within(detail()).getByRole("region", { name: "Medium findings" })).toBeTruthy();
    expect(within(detail()).queryByRole("region", { name: "Info findings" })).toBeNull();

    // The dropped draft stays folded until asked for, then says what was claimed and why it was dropped.
    expect(within(detail()).queryByRole("list", { name: "Dropped drafts" })).toBeNull();
    fireEvent.click(within(detail()).getByRole("button", { name: "1 draft dropped by the verifier" }));
    const drops = within(detail()).getByRole("list", { name: "Dropped drafts" });
    expect(drops.textContent).toContain("packages/workflows/src/step.ts:96");
    expect(drops.textContent).toContain("Refuted: The doc comment on runStep already says it journals the result.");
    expect(drops.textContent).toContain("Decided by packages/workflows/src/step.ts:88");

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
    const dismissed = await within(detail()).findByRole("region", { name: "Dismissed findings" });
    expect(dismissed.textContent).toContain("Journal cursor");
    expect(within(dismissed).getAllByRole("button")).toHaveLength(1);
    expect(within(detail()).queryByRole("region", { name: "Critical findings" })).toBeNull();
  });

  it("shows diagnostics as a tab: skipped files, stage notices, tokens and the trace key", async () => {
    openView("reviews");
    await screen.findByRole("list", { name: "Reviews" });
    fireEvent.click(row(315));
    fireEvent.click(detailTab("Diagnostics"));

    const panel = detail();
    const skipped = within(panel).getByRole("region", { name: "Skipped files" });
    expect(skipped.textContent).toContain("pnpm-lock.yaml");
    expect(skipped.textContent).toContain("lockfile");
    expect(skipped.textContent).toContain("generated file");

    const notices = within(panel).getByRole("region", { name: "Stage notices" });
    expect(notices.textContent).toContain("stage_left_out");
    expect(notices.textContent).toContain("Part 4 left out");

    const tokens = within(panel).getByLabelText("Token breakdown");
    expect(tokens.textContent).toContain("Input164,020");
    expect(tokens.textContent).toContain("Cached98,300");
    expect(tokens.textContent).toContain("Output18,744");
    expect(tokens.textContent).toContain("Reasoning21,610");
    expect(panel.textContent).toContain("traces/org_freecorps/rev_ember_315/41b9d0c.jsonl");
    expect(within(panel).getByRole("button", { name: "Copy key" })).toBeTruthy();
  });

  it("follows a deep link to one review, from the URL and from later hash changes", async () => {
    window.history.replaceState(null, "", "/#/reviews?review=rev_ember_312");
    renderApp({ initialSession: PREVIEW_SESSION });
    await screen.findByRole("list", { name: "Reviews" });
    await waitFor(() => expect(detailTitle()).toContain("move fixtures to R2-backed snapshots"));

    fireEvent.click(filter("No issues"));
    expect(rows()).toHaveLength(1);
    act(() => {
      window.location.hash = "#/reviews?review=rev_ember_318";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    // The link widens the filter so the review is visible, and selects it.
    await waitFor(() => expect(detailTitle()).toContain("resume step after DO eviction"));
    expect(filter("All").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows an honest empty state for a live session without realtime data", async () => {
    window.history.replaceState(null, "", "/#/reviews");
    renderApp({ initialSession: LIVE_SESSION });

    expect(await screen.findByText(/No reviews yet/)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Reviews" })).toBeNull();
  });
});

describe("dropped draft explanations", () => {
  const verifier = { verdict: "confirmed", reachable: true, actionable: true, reason: "It fails." } as const;
  const lines = ["a.ts:3"];
  const explain = (over: object) => dropExplanation({ verifier: { ...verifier, decidingLines: lines, ...over } });

  it("names what the verifier decided, with its reason and lines", () => {
    expect(explain({ verdict: "refuted" })).toEqual({ label: "Refuted", reason: "It fails.", lines });
    expect(explain({ reachable: false })).toEqual({ label: "Not reachable", reason: "It fails.", lines });
    expect(explain({ actionable: false })).toEqual({ label: "Not actionable", reason: "It fails.", lines });
  });

  it("keeps the deciding lines when the verifier gave no reason", () => {
    expect(explain({ verdict: "refuted", reason: "" })).toEqual({ label: "Refuted", lines });
  });

  it("leaves out evidence that did not decide the drop, and admits when none was recorded", () => {
    const overruled = { label: "The file it calls missing exists", lines: [] };
    expect(explain({})).toEqual(overruled);
    expect(explain({ verdict: "undetermined", reachable: false })).toEqual(overruled);
    expect(dropExplanation({})).toEqual({ label: "No reason recorded", lines: [] });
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
    })) as HTMLButtonElement;
    await pickBudget(budget, "10 min");
    expect(save).toHaveBeenCalledWith([{ repoId: "repo_ember", timeBudgetSeconds: 600 }]);
    await act(async () => {
      await publish(600);
    });
    expect(budget.textContent).toBe("10 min");
    expect(budget.disabled).toBe(true);
    await act(async () => {
      await publish(300);
      finish(false);
    });
    await waitFor(() => expect(budget.textContent).toBe("5 min"));
    expect(budget.disabled).toBe(false);
    expect(await screen.findByText("Couldn't save the review budget for freecorps/ember")).toBeTruthy();
    await pickBudget(budget, "15 min");
    finish(true);
    await waitFor(() => expect(budget.disabled).toBe(false));
    // A successful response alone must never pin a local selection over the current snapshot.
    expect(budget.textContent).toBe("5 min");
    await act(async () => {
      await publish(900);
    });
    expect(budget.textContent).toBe("15 min");
    await act(async () => {
      await publish(120);
    });
    expect(budget.textContent).toBe("2 min");
  });

  it("edits a repository's review profile over the org defaults and copies it as .prunae.yaml", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    openView("repositories");
    const open = await screen.findByRole("button", { name: "Edit review profile for freecorps/prunae" });
    // The preview repository overrides the level and its instructions.
    expect(open.textContent).toBe("thorough+2");
    fireEvent.click(open);

    const sheet = await screen.findByRole("dialog");
    expect(within(sheet).getByText("freecorps/prunae")).toBeTruthy();
    // An override shows what it replaces; inherited values show their source.
    expect(within(sheet).getByText(/from the balanced preset/)).toBeTruthy();
    expect(within(sheet).getByLabelText("Review model: deepseek-v4.1-flash (inherited)")).toBeTruthy();
    expect(within(sheet).getByLabelText("Max inline comments: 30 (inherited)")).toBeTruthy();
    // The seven cost settings and the four opt-in analyses stay dashboard-only.
    expect(within(sheet).getAllByText("Dashboard only")).toHaveLength(11);
    const effective = within(sheet).getByRole("region", { name: "Effective config" });
    expect(effective.textContent).toContain("deepseek-v4.1-flash");
    expect(effective.textContent).toContain("**/__snapshots__/**");

    // Reset the level to the org's (balanced), override the inline cap.
    fireEvent.click(within(sheet).getByRole("button", { name: "Reset Level to inherited" }));
    await waitFor(() => expect(within(sheet).getByLabelText("Max inline comments: 15 (inherited)")).toBeTruthy());
    fireEvent.click(within(sheet).getByRole("button", { name: "Override Max inline comments" }));
    fireEvent.change(within(sheet).getByRole("spinbutton", { name: "Max inline comments" }), {
      target: { value: "4" },
    });

    fireEvent.click(within(sheet).getByRole("button", { name: "Copy as .prunae.yaml" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const yaml = writeText.mock.calls[0]![0];
    expect(yaml).toContain("review:\n  level: balanced\n  comments:\n    max_inline: 4\n");
    expect(yaml).toContain('    ignore: ["**/__snapshots__/**"]');
    expect(yaml).not.toContain("models:");
    expect(yaml).not.toContain("ci:");

    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Review profile saved for freecorps/prunae")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Edit review profile for freecorps/prunae" }).textContent).toBe(
      "balanced+2",
    );
  });

  it("shows each repository's estimated 30-day review cost", async () => {
    openView("repositories");
    expect(await screen.findByRole("columnheader", { name: "Cost (30d)" })).toBeTruthy();
    const ember = screen.getByRole("row", { name: /Auto-review freecorps\/ember/ });
    const infra = screen.getByRole("row", { name: /Auto-review freecorps\/infra/ });
    expect(within(ember).getByText("$0.13")).toBeTruthy();
    expect(within(infra).getByText("$0.00")).toBeTruthy();
    expect(screen.getByLabelText("Total cost").textContent).toBe("$0.21");
    fireEvent.click(screen.getByRole("button", { name: "1h" }));
    expect(screen.getByRole("columnheader", { name: "Cost (1h)" })).toBeTruthy();
    expect(within(ember).getByText("$0.04")).toBeTruthy();
    expect(screen.getByLabelText("Total cost").textContent).toBe("$0.09");
  });

  it("limits the cost total to repositories matching the search", async () => {
    const useData = reviewsData.useReviewsData;
    vi.spyOn(reviewsData, "useReviewsData").mockImplementation(() => {
      const data = useData();
      // The search field appears at six repositories.
      const extra = { ...data.repositories[0]!, id: "extra", name: "extra", fullName: "freecorps/extra" };
      return { ...data, repositories: [...data.repositories, extra] };
    });
    openView("repositories");
    const search = await screen.findByRole("searchbox", { name: "Search repositories" });
    fireEvent.change(search, { target: { value: "ember" } });
    expect(screen.getByLabelText("Total cost").textContent).toBe("$0.13");
    fireEvent.change(search, { target: { value: "missing" } });
    expect(screen.getByLabelText("Total cost").textContent).toBe("$0.00");
    fireEvent.change(search, { target: { value: "" } });
    expect(screen.getByLabelText("Total cost").textContent).toBe("$0.21");
  });

  it("cycles through descending, ascending and default order across cost periods", async () => {
    openView("repositories");
    const button = await screen.findByRole("button", { name: "Cost (30d)" });
    const order = () => screen.getAllByRole("switch").map((item) => item.getAttribute("aria-label"));
    const initial = order();
    fireEvent.click(button);
    expect(screen.getByRole("columnheader", { name: "Cost (30d)" }).getAttribute("aria-sort")).toBe("descending");
    expect(order().slice(0, 3)).toEqual([
      "Auto-review freecorps/ember",
      "Auto-review freecorps/prunae",
      "Auto-review freecorps/opendesign-sdk",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "1h" }));
    expect(order()[1]).toBe("Auto-review freecorps/prunae");
    fireEvent.click(screen.getByRole("button", { name: "Cost (1h)" }));
    expect(screen.getByRole("columnheader", { name: "Cost (1h)" }).getAttribute("aria-sort")).toBe("ascending");
    expect(order()).toEqual([
      "Auto-review freecorps/infra",
      "Auto-review freecorps/legacy-site",
      "Auto-review freecorps/opendesign-sdk",
      "Auto-review freecorps/prunae",
      "Auto-review freecorps/ember",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Cost (1h)" }));
    expect(order()).toEqual(initial);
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
      screen.getByRole("combobox", { name: "Review budget for freecorps/ember" }) as HTMLButtonElement;
    expect(budget().textContent).toBe("5 min");
    await pickBudget(budget(), "10 min");
    await waitFor(() => expect(budget().textContent).toBe("10 min"));
    expect(
      screen.getByRole("combobox", { name: "Review budget for freecorps/legacy-site" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(emberRow.textContent).toContain("Changes requested");

    fireEvent.click(screen.getByRole("button", { name: "Show reviews for freecorps/ember" }));
    await screen.findByRole("list", { name: "Reviews" });
    expect(rows()).toHaveLength(3);
    expect(rows().every((r) => r.getAttribute("aria-label")?.includes("freecorps/ember"))).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Clear repository filter freecorps/ember" }));
    expect(rows()).toHaveLength(7);
  });
});
