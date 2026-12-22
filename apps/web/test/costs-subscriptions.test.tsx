import { render } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { CostsDataProvider } from "../src/components/costs/costs-data-provider";
import { COSTS_REFS, useCostsDataWithSpend } from "../src/lib/use-costs-data";

const { query } = vi.hoisted(() => ({ query: vi.fn(() => ({ status: "loading" })) }));
vi.mock("@freecorps/ember-react", () => ({ useMutation: () => ({}), useQueryState: query }));
vi.mock("@/lib/session", () => ({
  useSession: () => ({ session: { mode: "live" }, client: {}, activeOrg: { id: "abc", shard: "org:abc" } }),
}));
vi.mock("@/lib/use-reviews-data", () => ({
  useReviewsData: () => ({ reviews: Array.from({ length: 25 }, (_, i) => ({ id: String(i) })) }),
}));

function Spend() {
  useCostsDataWithSpend();
  return null;
}

it("skips inactive costs queries and watches one bounded spend batch only while mounted", () => {
  const { rerender, unmount } = render(<CostsDataProvider active={false}>{null}</CostsDataProvider>);
  expect(query).toHaveBeenCalledTimes(4);
  for (const ref of [
    COSTS_REFS.endpointsList,
    COSTS_REFS.endpointsGetModelRoles,
    COSTS_REFS.usageSummary,
    COSTS_REFS.usageByReviews,
  ]) {
    expect(query).toHaveBeenCalledWith(ref, "skip", { shard: "org:abc" });
  }
  rerender(
    <CostsDataProvider>
      <Spend />
    </CostsDataProvider>,
  );
  expect(query).toHaveBeenCalledWith(
    COSTS_REFS.usageByReviews,
    { reviewIds: Array.from({ length: 20 }, (_, i) => String(i)) },
    { shard: "org:abc" },
  );
  rerender(<CostsDataProvider>{null}</CostsDataProvider>);
  expect(query).toHaveBeenLastCalledWith(COSTS_REFS.usageByReviews, "skip", { shard: "org:abc" });
  unmount();
});
