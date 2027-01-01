import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { PackageAlerts } from "@/components/reviews/package-alerts";
import type { PackageBreakRow, PackageLocations } from "@/components/reviews/types";

afterEach(cleanup);

const gone: PackageBreakRow = {
  index: 0,
  kind: "name",
  package: "@acme/lib",
  subpath: "./sub",
  name: "used",
  certain: true,
  path: "src/a b.ts",
  line: 7,
  repositories: 2,
  uses: 3,
};
const packages = { status: "checked" as const, breaks: [gone], more: 0, unread: 0, baseSha: "abc" };

it("says what went away, and where it is used once GitHub confirmed the access", async () => {
  const found: PackageLocations = {
    hidden: 1,
    repositories: [
      {
        fullName: "acme/app",
        sha: "def",
        breaks: [{ index: 0, uses: [{ path: "src/x.ts", line: 3, range: "^1.0.0" }], more: 2 }],
      },
    ],
  };
  const onLocate = vi.fn(async () => found);
  render(<PackageAlerts packages={packages} repo="acme/lib" onLocate={onLocate} />);
  const text = () => screen.getByRole("region", { name: "Impact on other repositories" }).textContent;
  const href = (name: string) => screen.getByRole("link", { name }).getAttribute("href");
  expect(text()).toContain("No longer exported · used from @acme/lib/sub");
  expect(text()).toContain("Used on 3 lines in 2 other repositories");
  expect(text()).not.toContain("acme/app");
  expect(href("src/a b.ts:7")).toBe("https://github.com/acme/lib/blob/abc/src/a%20b.ts#L7");
  fireEvent.click(screen.getByRole("button", { name: "Show where" }));
  expect(await screen.findByText("acme/app")).toBeTruthy();
  expect(href("src/x.ts:3")).toBe("https://github.com/acme/app/blob/def/src/x.ts#L3");
  expect(text()).toContain("declares ^1.0.0");
  expect(text()).toContain("and 2 more lines");
  expect(text()).toContain("1 repository not shown");
});

it("tells a doubt, a running check and a failed one from a clean review", () => {
  const onLocate = async () => null;
  const view = (value: Parameters<typeof PackageAlerts>[0]["packages"]) => (
    <PackageAlerts packages={value} repo="acme/lib" onLocate={onLocate} />
  );
  const { rerender, container } = render(view({ ...packages, breaks: [{ ...gone, certain: false }], unread: 1 }));
  expect(container.textContent).toContain("May no longer be exported");
  expect(container.textContent).toContain("1 repository has no index yet");
  const empty = { ...packages, breaks: [] };
  rerender(view({ ...empty, status: "pending" }));
  expect(container.textContent).toContain("Comparing exports");
  rerender(view({ ...empty, status: "unavailable" }));
  expect(container.textContent).toContain("could not be compared");
  rerender(view(undefined));
  expect(container.textContent).toBe("");
});
