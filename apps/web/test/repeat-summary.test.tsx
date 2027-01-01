import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { RepeatSummary } from "@/components/reviews/repeat-summary";

afterEach(cleanup);

const row = {
  added: { name: "limited", path: "src/a b.ts", line: 3, endLine: 9 },
  existing: { name: "mapLimited", path: "src/pool.ts", line: 40, endLine: 50 },
  reason: "Export <b>mapLimited</b>.",
};

it("links both functions at the reviewed commit and shows the reason as text", () => {
  const props = { repo: "acme/api", sha: "abc" };
  const view = render(<RepeatSummary {...props} repeats={{ status: "checked", repeats: [row], unsettled: 1 }} />);
  const text = () => screen.getByRole("region", { name: "Repeated functions" }).textContent;
  expect(screen.getByRole("link", { name: "src/a b.ts:3" }).getAttribute("href")).toBe(
    "https://github.com/acme/api/blob/abc/src/a%20b.ts#L3",
  );
  expect(text()).toContain("Already there: mapLimited in src/pool.ts:40");
  expect(text()).toContain("Export <b>mapLimited</b>.");
  expect(text()).toContain("1 similar function was not compared.");
  view.rerender(<RepeatSummary {...props} repeats={{ status: "unavailable", repeats: [], unsettled: 0 }} />);
  expect(text()).toContain("could not be compared");
  view.rerender(<RepeatSummary {...props} repeats={undefined} />);
  expect(screen.queryByRole("region")).toBeNull();
});
