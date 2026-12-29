import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { attentionReviews } from "../src/components/overview/attention.ts";
import { KpiStrip } from "../src/components/overview/kpi-strip.tsx";
import { SpendCard } from "../src/components/overview/overview-cards.tsx";
import { createPreviewPulse } from "../src/components/overview/preview-pulse.ts";
import type { ReviewRow } from "../src/components/reviews/types.ts";
import { PREVIEW_SESSION } from "../src/lib/session.ts";
import * as costs from "../src/lib/use-costs-data.ts";
import { LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

const DAY = 86_400_000;

function review(patch: Partial<ReviewRow>): ReviewRow {
  return {
    id: "r",
    repoId: "repo",
    repoFullName: "freecorps/prunae",
    prNumber: 1,
    prTitle: "t",
    prAuthor: "a",
    headSha: "abc",
    trigger: "opened",
    status: "completed",
    filesChanged: 1,
    filesReviewed: 1,
    filesSkipped: 0,
    findingsPosted: 0,
    tokens: { input: 0, cached: 0, output: 0, reasoning: 0 },
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
    startedAt: 0,
    ...patch,
  };
}

describe("overview", () => {
  useCleanPage();

  it("keeps the dashboard visible instead of starting setup when the API is unavailable", async () => {
    renderApp({ initialSession: LIVE_SESSION });
    expect(await screen.findByText(/Could not load LLM endpoints/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Last 7 days" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Setup progress" })).toBeNull();
  });

  it.each([true, false])(
    "distinguishes endpoint errors from spend errors (endpointsUnavailable: %s)",
    async (endpointsUnavailable) => {
      const useCostsData = costs.useCostsData;
      vi.spyOn(costs, "useCostsData").mockImplementation(() => ({
        ...useCostsData(),
        endpoints: [],
        endpointsUnavailable,
        error: "Query failed",
      }));
      renderApp({ initialSession: PREVIEW_SESSION });
      await screen.findByRole("region", { name: "Last 7 days" });
      expect(Boolean(screen.queryByText(/Could not load LLM endpoints/))).toBe(endpointsUnavailable);
      expect(Boolean(screen.queryByRole("region", { name: "Setup progress" }))).toBe(!endpointsUnavailable);
    },
  );

  it.each([true, false])("shows missing LLM setup only after endpoints load (loading: %s)", async (loading) => {
    const useCostsData = costs.useCostsData;
    vi.spyOn(costs, "useCostsData").mockImplementation(() => ({ ...useCostsData(), loading, endpoints: [] }));
    renderApp({ initialSession: PREVIEW_SESSION });

    await screen.findByRole("region", { name: "Last 7 days" });
    const banner = screen.queryByRole("region", { name: "Setup progress" });
    if (loading) expect(banner).toBeNull();
    else expect(banner?.textContent).toContain("Connect an LLM");
  });

  it("picks reviews that need attention from the last 7 days, newest first", () => {
    const now = 30 * DAY;
    const picked = attentionReviews(
      [
        review({ id: "ok", verdict: "approve", startedAt: now - DAY }),
        review({ id: "changes", verdict: "request_changes", startedAt: now - 2 * DAY }),
        review({ id: "failed", status: "failed", startedAt: now - DAY / 2 }),
        review({ id: "partial", verdict: "partial", startedAt: now - 3 * DAY }),
        review({ id: "old", verdict: "request_changes", startedAt: now - 8 * DAY }),
        review({ id: "running", status: "reviewing", startedAt: now - 60_000 }),
      ],
      now,
    );
    expect(picked.map((r) => r.id)).toEqual(["failed", "changes", "partial"]);
  });

  it("says so instead of comparing weeks while the server is still totalling older spend", () => {
    const pulse = createPreviewPulse(Date.now());
    const { rerender } = render(<SpendCard pulse={pulse} />);
    expect(screen.queryByText("Still totalling older calls")).toBeNull();
    expect(screen.getByTitle("Against the previous 7 days")).toBeTruthy();
    rerender(<SpendCard pulse={{ ...pulse, spendPartial: true }} />);
    expect(screen.getByText("Still totalling older calls")).toBeTruthy();
    expect(screen.queryByTitle("Against the previous 7 days")).toBeNull();
  });

  it("shows the denominator for helpful votes and hides incomplete estimates", () => {
    const now = Date.UTC(2026, 11, 16, 12);
    const data = createPreviewPulse(now);
    const current = { ...data.current, accepted: 1, rejected: 1, posted: 10, fixed: 3, precision: 0.5 };
    const props = { allowance: undefined, now, loading: false };
    const { rerender } = render(<KpiStrip {...props} pulse={{ ...data, current }} />);
    expect(screen.getByText(/1\/2 helpful.*2\/10 rated/)).toBeTruthy();
    expect(screen.getByText("3/10 verified fixed")).toBeTruthy();
    rerender(
      <KpiStrip {...props} pulse={{ ...data, current: { ...current, precision: null, accepted: 0, rejected: 0 } }} />,
    );
    expect(screen.getByText(/No votes yet/)).toBeTruthy();
    rerender(<KpiStrip {...props} pulse={{ ...data, current, feedbackPartial: true }} />);
    expect(screen.getByText("Incomplete history")).toBeTruthy();
    expect(screen.queryByText(/1\/2 helpful/)).toBeNull();
    expect(screen.queryByText("3/10 verified fixed")).toBeNull();
  });

  it("shapes the preview pulse like overview:pulse (14 days, current vs previous week)", () => {
    const now = Date.UTC(2026, 11, 16, 12);
    const pulse = createPreviewPulse(now);
    expect(pulse.days).toHaveLength(14);
    expect(pulse.days[13]?.start).toBe(now - DAY);
    expect(pulse.current.end).toBe(now);
    expect(pulse.current.reviews).toBe(pulse.days.slice(7).reduce((sum, d) => sum + d.reviews, 0));
    expect(pulse.current.precision).toBeGreaterThan(0);
    expect(pulse.current.precision).toBeLessThanOrEqual(1);
  });

  it("shows KPIs, what needs attention and live reviews in the preview workspace", async () => {
    renderApp({ initialSession: PREVIEW_SESSION });

    expect(await screen.findByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
    const kpis = screen.getByRole("region", { name: "Last 7 days" });
    for (const label of ["Reviews · 7d", "Helpful votes", "Median duration", "Allowance · 7d"]) {
      expect(within(kpis).getByRole("heading", { name: label })).toBeTruthy();
    }
    const attention = screen.getByRole("region", { name: "Needs attention" });
    expect(within(attention).getByRole("link", { name: /rule proposals? waiting for review/ })).toBeTruthy();
    const firstReview = within(attention).getByRole("link", { name: /resume step after DO eviction/ });
    expect(firstReview.getAttribute("href")).toMatch(/^#\/reviews\?review=/);
    expect(within(screen.getByRole("region", { name: "Live" })).getAllByRole("link").length).toBeGreaterThan(0);
    expect(screen.queryByText("Preview workspace")).toBeNull();

    // Setup stays reachable once the workspace is configured; skipping it returns to the data.
    fireEvent.click(screen.getByRole("button", { name: "Setup" }));
    expect(await screen.findByRole("heading", { name: "Install the @prunae GitHub App" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip setup" }));
    expect(await screen.findByRole("region", { name: "Last 7 days" })).toBeTruthy();
  });
});
