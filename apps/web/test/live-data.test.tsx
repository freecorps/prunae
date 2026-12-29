import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { FindingRow, ReviewDetail } from "../src/components/reviews/types.ts";

const { calls, answers, refuse } = vi.hoisted(() => ({
  calls: [] as [string, unknown][],
  answers: new Map<string, unknown>(),
  refuse: { value: false },
}));

vi.mock("@freecorps/ember-client", async (original) => ({
  ...(await original<object>()),
  makeFunctionReference: (name: string) => name,
}));
vi.mock("@freecorps/ember-react", () => ({
  useQueryState: (ref: string) =>
    answers.has(ref) ? { status: "success", data: answers.get(ref) } : { status: "loading" },
  useAction: (ref: string) => async (args: unknown) => {
    calls.push([ref, args]);
    if (refuse.value) throw new Error("no");
    return answers.get(ref) ?? null;
  },
  useMutation: (ref: string) => ({
    safe: async (args: unknown) => {
      calls.push([ref, args]);
      return refuse.value ? { ok: false, error: new Error("no") } : { ok: true };
    },
  }),
}));
vi.mock("@/lib/session", async (original) => ({
  ...(await original<object>()),
  useSession: () => ({
    session: { mode: "live" },
    client: {},
    activeOrg: { id: "org_a", name: "A", shard: "org:a" },
  }),
}));

const { ReviewsDataProvider } = await import("../src/components/reviews/reviews-data-provider.tsx");
const { FindingsInspector } = await import("../src/components/reviews/findings-inspector.tsx");
const { RulesDataProvider } = await import("../src/components/rules/rules-data-provider.tsx");
const { AutomationSettings } = await import("../src/components/settings/automation-settings.tsx");
const { Toaster } = await import("../src/components/ui/sonner.tsx");
const { useRulesData } = await import("../src/lib/use-rules-data.ts");

beforeEach(() => {
  calls.length = 0;
  answers.clear();
  refuse.value = false;
});
afterEach(cleanup);

it("reads the automatic review switches from the organization and saves only the one that changed", async () => {
  answers.set("profiles:getAutomation", { autoReviewNewRepos: false, reviewDrafts: true });
  render(
    <ReviewsDataProvider>
      <AutomationSettings />
      <Toaster />
    </ReviewsDataProvider>,
  );
  const auto = screen.getByRole("switch", { name: "Auto-review new repositories" });
  expect(auto.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByRole("switch", { name: "Review draft pull requests" }).getAttribute("aria-checked")).toBe("true");

  await act(async () => void fireEvent.click(auto));
  expect(calls).toEqual([["profiles:setAutomation", { autoReviewNewRepos: true }]]);

  refuse.value = true;
  await act(async () => void fireEvent.click(auto));
  expect(await screen.findByText("Couldn't save the setting")).toBeTruthy();
});

it("shows no switch before the organization's settings arrive", () => {
  render(
    <ReviewsDataProvider>
      <AutomationSettings />
    </ReviewsDataProvider>,
  );
  expect(screen.queryByRole("switch")).toBeNull();
});

it("rejects a proposal instead of deleting it, and approves through the approval function", async () => {
  function Actions() {
    const { approve, reject } = useRulesData();
    return (
      <>
        <button onClick={() => void reject("r1")}>reject</button>
        <button onClick={() => void approve("r2")}>approve</button>
        <button onClick={() => void approve("r3", { rule: " Edited rule text. ", pathGlob: "" })}>edit</button>
      </>
    );
  }
  render(
    <ReviewsDataProvider>
      <RulesDataProvider>
        <Actions />
      </RulesDataProvider>
    </ReviewsDataProvider>,
  );
  for (const name of ["reject", "approve", "edit"]) {
    await act(async () => void fireEvent.click(screen.getByRole("button", { name })));
  }
  expect(calls).toEqual([
    ["rules:reject", { ruleId: "r1" }],
    ["rules:approve", { ruleId: "r2" }],
    ["rules:approve", { ruleId: "r3", rule: "Edited rule text.", rationale: null, pathGlob: null }],
  ]);
});

const finding = (id: string, title: string, path: string): FindingRow => ({
  id,
  path,
  line: 12,
  severity: "high",
  category: "correctness",
  confidence: 0.9,
  title,
  body: "It breaks.",
  status: "posted",
});

function inspector(row: FindingRow) {
  const detail = { review: { status: "completed", repoFullName: "a/b", prNumber: 1 }, parts: [], findings: [row] };
  render(
    <ReviewsDataProvider>
      <FindingsInspector detail={detail as unknown as ReviewDetail} onFeedback={async () => true} />
    </ReviewsDataProvider>,
  );
}

it("loads the code of a finding when its card opens, in any language", async () => {
  answers.set("findings:snippet", { code: "def charge():\n    pass", startLine: 11 });
  inspector(finding("f1", "Charge does nothing", "pay/charge.py"));
  expect(calls).toEqual([]);
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: /Charge does nothing/ })));
  expect(calls).toEqual([["findings:snippet", { findingId: "f1" }]]);
  expect(await screen.findByText(/def charge/)).toBeTruthy();
  expect(screen.getByText("pay/charge.py · L11")).toBeTruthy();
});

it("shows bold text and paragraphs in a finding's description", async () => {
  inspector({
    ...finding("f1", "Charge does nothing", "pay/charge.ts"),
    body: "Breaks in src/** and lib/**.\n\n**Suggested fix** Call `a ** b`.",
  });
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: /Charge does nothing/ })));
  const bold = screen.getByText("Suggested fix");
  expect(bold.tagName).toBe("STRONG");
  expect(bold.closest("p")?.textContent).toBe("Breaks in src/** and lib/**.\n\nSuggested fix Call a ** b.");
  expect(bold.closest("p")?.className).toContain("whitespace-pre-line");
});

it("says when the code of a finding could not be loaded", async () => {
  refuse.value = true;
  inspector(finding("f1", "Charge does nothing", "pay/charge.ts"));
  await act(async () => void fireEvent.click(screen.getByRole("button", { name: /Charge does nothing/ })));
  expect(await screen.findByText("The code could not be loaded.")).toBeTruthy();
});
