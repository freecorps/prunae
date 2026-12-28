import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { RegressionSummary } from "@/components/reviews/regression-summary";

afterEach(cleanup);

const check = {
  id: "c1",
  status: "alert" as const,
  path: "src/a b.ts",
  line: 7,
  reason: "The lock is gone.",
  condition: "Two webhooks charge the card twice.",
  prNumber: 9,
  fixSha: "4be1c09d7a52f3e68b90c1d2e3f4a5b6c7d8e9f0",
  fixKind: "fix" as const,
};

it("links the changed line, the original pull request and the correction", () => {
  render(<RegressionSummary regressions={{ unavailable: false, checks: [check] }} repo="acme/app" sha="abc" />);
  const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");
  expect(screen.getByRole("region", { name: "Known regressions" }).textContent).toContain(
    "Brings a corrected bug back",
  );
  expect(href("src/a b.ts:7")).toBe("https://github.com/acme/app/blob/abc/src/a%20b.ts#L7");
  expect(href("#9")).toBe("https://github.com/acme/app/pull/9");
  expect(href("4be1c09")).toBe(`https://github.com/acme/app/commit/${check.fixSha}`);
});

it("tells an unsettled check and an unavailable comparison from a clean review", () => {
  const { rerender, container } = render(
    <RegressionSummary
      regressions={{ unavailable: false, checks: [{ ...check, status: "inconclusive" }] }}
      repo="acme/app"
      sha="abc"
    />,
  );
  expect(container.textContent).toContain("Not settled");
  rerender(<RegressionSummary regressions={{ unavailable: true, checks: [] }} repo="acme/app" sha="abc" />);
  expect(container.textContent).toContain("could not be compared");
  rerender(
    <RegressionSummary regressions={{ unavailable: false, pending: true, checks: [] }} repo="acme/app" sha="abc" />,
  );
  expect(container.textContent).toContain("Comparing this pull request");
  rerender(<RegressionSummary regressions={undefined} repo="acme/app" sha="abc" />);
  expect(container.textContent).toBe("");
});
