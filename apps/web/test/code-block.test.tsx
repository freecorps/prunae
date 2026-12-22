import { it, vi, expect } from "vite-plus/test";
import { act, render } from "@testing-library/react";
import { CodeBlock } from "../src/components/ai-elements/code-block";
import { codeToHtml } from "@/lib/highlighter";
const { jobs } = vi.hoisted(() => ({ jobs: [] as (() => void)[] }));
vi.mock("@/lib/highlighter", () => ({
  codeToHtml: vi.fn((code: string) => new Promise((resolve) => jobs.push(() => resolve("<pre>" + code + "</pre>")))),
}));
it("keeps line numbers while highlighting loads and after failure", async () => {
  vi.mocked(codeToHtml).mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
  const ui = render(<CodeBlock language="typescript" code={"a\nb"} showLineNumbers />);
  const numbers = () => Array.from(ui.container.querySelectorAll("[aria-hidden]"), (el) => el.textContent);
  expect(numbers()).toEqual(["1", "2"]);
  await act(async () => {});
  expect(numbers()).toEqual(["1", "2"]);
});
it.each([true, false])("discards obsolete highlights (old finishes first: %s)", async (oldFirst) => {
  const ui = render(<CodeBlock language="typescript" code="OLD" />);
  const old = jobs.splice(0);
  ui.rerender(<CodeBlock language="typescript" code="NEW" />);
  const current = jobs.splice(0);
  expect(ui.container.textContent).toBe("NEW");
  for (const batch of oldFirst ? [old, current] : [current, old]) {
    await act(async () => {
      batch.forEach((f) => f());
    });
    expect(ui.container.textContent).not.toContain("OLD");
  }
  expect(ui.container.querySelectorAll("pre")).toHaveLength(2);
  expect(ui.container.textContent).toContain("NEW");
});
