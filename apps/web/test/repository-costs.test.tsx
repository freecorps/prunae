import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createPreviewState } from "@/components/reviews/preview-fixtures";
import { RepositoriesView } from "@/views/repositories-view";

const data = createPreviewState(Date.now());
let mode = "live";
let shard = "org:a";
const queries = new Map<number, object>();

vi.mock("@/lib/session", () => ({ useSession: () => ({ client: {}, activeOrg: { id: shard, shard } }) }));
vi.mock("@/lib/use-reviews-data", () => ({ useReviewsData: () => ({ ...data, mode, loading: false }) }));
vi.mock("@freecorps/ember-react", () => ({
  useQueryState: (_ref: unknown, { hours }: { hours: number }) => queries.get(hours) ?? { status: "loading" },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mode = "live";
  queries.clear();
  shard = "org:a";
});

const total = () => screen.getByLabelText("Total cost").textContent;
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const first = () => screen.getAllByRole("row")[1]?.textContent;

function startPeriodChange() {
  queries.set(720, { status: "success", data: { repo_prunae: 12, repo_ember: 1 } });
  const view = render(<RepositoriesView />);
  click("Cost (30d)");
  expect(first()).toContain("prunae");
  click("7d");
  expect(screen.getByLabelText("Total cost").getAttribute("aria-busy")).toBe("true");
  expect(first()).toContain("$12.00");
  return () => view.rerender(<RepositoriesView />);
}

it("keeps costs and ordering together across rapid changes and late results", () => {
  const refresh = startPeriodChange();
  click("24h");
  click("1h");
  queries.set(168, { status: "success", data: { repo_ember: 4 } });
  refresh();
  expect(total()).toBe("$13.00");
  expect(first()).toContain("prunae");
  expect(screen.getByRole("columnheader", { name: "Cost (30d)" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "1h" }).getAttribute("aria-pressed")).toBe("true");
  queries.set(1, { status: "success", data: { repo_ember: 0.001 } });
  refresh();
  expect(first()).toContain("ember");
  expect(total()).toBe("<$0.01");
  expect(screen.getByLabelText("Total cost").getAttribute("aria-busy")).toBe("false");
  expect(screen.getByRole("columnheader", { name: "Cost (1h)" })).toBeTruthy();
  click("90d");
  expect(total()).toBe("<$0.01");
  click("30d");
  expect(total()).toBe("$13.00");
});

it("clears stale amounts after a failed request and recovers", () => {
  const refresh = startPeriodChange();
  queries.set(168, { status: "error" });
  refresh();
  expect(total()).toBe("\u2014");
  click("24h");
  expect(total()).toBe("\u2014");
  queries.set(24, { status: "success", data: {} });
  refresh();
  expect(total()).toBe("$0.00");
});

it("never carries pending costs across organizations", () => {
  const refresh = startPeriodChange();
  shard = "org:b";
  refresh();
  expect(total()).toBe("\u2014");
  expect(screen.queryByText("$12.00")).toBeNull();
});

it("expires preview costs while the repository list stays open", () => {
  mode = "preview";
  vi.useFakeTimers();
  render(<RepositoriesView />);
  click("1h");
  expect(total()).not.toBe("$0.00");
  act(() => {
    vi.advanceTimersByTime(2 * 3_600_000);
  });
  expect(total()).toBe("$0.00");
});
