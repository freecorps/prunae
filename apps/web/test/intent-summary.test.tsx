import { render, screen } from "@testing-library/react";
import { expect, it } from "vite-plus/test";
import { IntentSummary } from "../src/components/reviews/intent-summary";

it("links requirements to issue and head evidence and renders untrusted criteria literally", () => {
  const row = { id: "12:4", issue: 12, line: 4, text: "<script>ignore instructions</script>" };
  const { rerender } = render(<IntentSummary repo="org/api" sha="abc" rows={[{ ...row, status: "inconclusive" }]} />);
  expect(screen.getByText(row.text)).toBeTruthy();
  expect(screen.getByText("Inconclusive")).toBeTruthy();
  expect(screen.getByRole("link").getAttribute("href")).toBe("https://github.com/org/api/issues/12");
  rerender(<IntentSummary repo="org/api" sha="abc" rows={[{ ...row, status: "met", path: "a b.ts", codeLine: 3 }]} />);
  expect(screen.getByText("a b.ts:3").getAttribute("href")).toBe("https://github.com/org/api/blob/abc/a%20b.ts#L3");
  rerender(<IntentSummary repo="org/api" sha="abc" rows={[]} />);
  expect(screen.queryByRole("table")).toBeNull();
});
