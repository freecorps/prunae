import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { CiSummary } from "../src/components/reviews/ci-summary";

it("shows only active diagnostics and links to the failed job", () => {
  const { rerender } = render(
    <CiSummary
      repo="org/api"
      ci={[
        {
          runId: 7,
          attempt: 1,
          jobId: 42,
          step: 2,
          kind: "compiler",
          state: "completed",
          location: { path: "a.ts", line: 2 },
        },
      ]}
    />,
  );
  expect(screen.getByRole("link", { name: /Compiler error/ }).getAttribute("href")).toBe(
    "https://github.com/org/api/actions/runs/7/job/42",
  );
  expect(screen.getByText("a.ts:2")).toBeTruthy();
  rerender(<CiSummary repo="org/api" ci={[{ runId: 7, attempt: 2, state: "unavailable", kind: "job" }]} />);
  expect(screen.getByText(/Diagnostics unavailable/)).toBeTruthy();
  expect(screen.queryByText("a.ts:2")).toBeNull();
  rerender(<CiSummary repo="org/api" ci={[]} />);
  expect(screen.queryByRole("region", { name: "CI failures" })).toBeNull();
});
