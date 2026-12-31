import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

type Doc = Record<string, unknown>;
type Answer = Doc[] | Doc | null | Error | ((args: Doc) => unknown);

/** The live dashboard over a fake API: `api.answers` maps a query to its data (missing: loading), an error or a function. */
const { api, LOADING } = vi.hoisted(() => ({
  api: {
    calls: [] as [string, Record<string, unknown>][],
    answers: new Map<string, unknown>(),
    refused: new Set<string>(),
    states: new Map<unknown, unknown>(),
    mutations: new Map<string, unknown>(),
  },
  LOADING: { status: "loading" },
}));
vi.mock("@freecorps/ember-client", async (original) => ({
  ...(await original<object>()),
  makeFunctionReference: (name: string) => name,
}));
vi.mock("@freecorps/ember-react", () => ({
  useQueryState: (ref: string, args: unknown) => {
    if (args === "skip" || !api.answers.has(ref)) return LOADING;
    const found = api.answers.get(ref);
    const answer = typeof found === "function" ? found(args) : found;
    if (answer === undefined) return LOADING;
    // Like the real hook, the same answer keeps its identity between renders.
    if (!api.states.has(answer)) {
      api.states.set(
        answer,
        answer instanceof Error ? { status: "error", error: answer } : { status: "success", data: answer },
      );
    }
    return api.states.get(answer);
  },
  useAction: () => async () => null,
  useMutation: (ref: string) => {
    if (!api.mutations.has(ref)) {
      api.mutations.set(ref, {
        safe: async (args: Record<string, unknown>) => {
          api.calls.push([ref, args]);
          return api.refused.has(ref)
            ? { ok: false, error: new Error("refused by the API") }
            : { ok: true, value: "ep_new" };
        },
      });
    }
    return api.mutations.get(ref);
  },
}));
const session = vi.hoisted(() => ({
  session: { mode: "live" },
  client: { action: async () => ({ models: [], source: "fallback" }) },
  activeOrg: { id: "org_a", name: "A", shard: "org:a" },
}));
vi.mock("@/lib/session", async (original) => ({ ...(await original<object>()), useSession: () => session }));

const { ReviewsDataProvider } = await import("../src/components/reviews/reviews-data-provider.tsx");
const { CostsDataProvider } = await import("../src/components/costs/costs-data-provider.tsx");
const { RulesDataProvider } = await import("../src/components/rules/rules-data-provider.tsx");
const { OverviewView } = await import("../src/views/overview-view.tsx");
const { CostsModelsView } = await import("../src/views/costs-models-view.tsx");
const { RepositoriesView } = await import("../src/views/repositories-view.tsx");
const { ReviewsView } = await import("../src/views/reviews-view.tsx");
const { FindingsInspector } = await import("../src/components/reviews/findings-inspector.tsx");
const { DiagnosticsPanel } = await import("../src/components/reviews/diagnostics-panel.tsx");
const { OrgReviewDefaults } = await import("../src/components/profile/review-profile-forms.tsx");
const { toReviewDetail } = await import("../src/lib/use-reviews-data.ts");
const { spendFromReviews } = await import("../src/lib/use-costs-data.ts");
const { Toaster } = await import("../src/components/ui/sonner.tsx");
const { TooltipProvider } = await import("../src/components/ui/tooltip.tsx");

const now = Date.now();
const ROLES = ["review", "critique", "chat", "mechanical"];

const answer = (ref: string, value: Answer) => void api.answers.set(ref, value);
const repo = (id: string, autoReview = false): Doc => ({
  _id: id,
  githubRepoId: 1,
  owner: "freecorps",
  name: id,
  fullName: `freecorps/${id}`,
  defaultBranch: "main",
  enabled: true,
  autoReview,
  timeBudgetSeconds: 300,
  updatedAt: 0,
});
const review = (id: string, patch: Doc = {}): Doc => ({
  _id: id,
  repoId: "prunae",
  prNumber: 7,
  prTitle: `Title of ${id}`,
  prAuthor: "ada",
  baseSha: "b",
  headSha: "abcdef1",
  trigger: "opened",
  status: "completed",
  verdict: "approve",
  filesChanged: 3,
  filesReviewed: 3,
  filesSkipped: 0,
  findingsPosted: 0,
  totalInputTokens: 0,
  totalCachedTokens: 0,
  totalOutputTokens: 0,
  totalReasoningTokens: 0,
  estimatedUsd: 0,
  estimatedPlanCredits: 0,
  startedAt: now - 60_000,
  completedAt: now,
  ...patch,
});
const endpoint = (id: string, patch: Doc = {}): Doc => ({
  _id: id,
  _creationTime: 0,
  name: id,
  provider: "opendesign",
  providerLabel: "OpenDesign",
  baseUrl: "https://amr-link.open-design.ai/v1",
  secretRefHint: "OPEN…_KEY",
  hasSecretRef: true,
  planId: "pro",
  maxConcurrency: 30,
  headroomSlots: 2,
  costScale: 1,
  enabled: true,
  updatedAt: 0,
  lanes: { chat: 30, review: 28, background: 28 },
  ...patch,
});
const roles = (endpointId: string): Doc[] =>
  ROLES.map((role) => ({ role, endpointId, model: "deepseek-v4.1-flash-eco", reasoning: "auto" }));
const part = (status: string): Doc => ({
  _id: `part_${status}`,
  partIndex: 0,
  files: ["a.ts"],
  status,
  hedged: false,
  degraded: false,
  lookupCalls: 0,
  findingsDrafted: 0,
});
const detailOf = (doc: Doc, parts: Doc[] = [], findings: Doc[] = []) =>
  toReviewDetail({ review: doc, parts, findings } as never, "freecorps/prunae");

function Page({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider>
      <ReviewsDataProvider>
        <CostsDataProvider>
          <RulesDataProvider>
            {children}
            <Toaster />
          </RulesDataProvider>
        </CostsDataProvider>
      </ReviewsDataProvider>
    </TooltipProvider>
  );
}
const show = (view: ReactNode) => render(<Page>{view}</Page>);
const sent = (ref: string) => api.calls.filter(([name]) => name === ref).map(([, args]) => args);
const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));
const text = () => document.body.textContent ?? "";

const NO_REVIEWS: Doc[] = [];
beforeEach(() => {
  MotionGlobalConfig.skipAnimations = true;
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  api.calls.length = 0;
  api.answers.clear();
  api.refused.clear();
  api.states.clear();
  answer("repos:list", [repo("prunae"), repo("ember"), repo("infra")]);
  answer("reviews:listByRepo", NO_REVIEWS);
  answer("endpoints:list", [endpoint("ep1"), endpoint("ep2", { name: "Backup" })]);
  answer("endpoints:getModelRoles", roles("ep1"));
});
afterEach(() => {
  toast.dismiss();
  cleanup();
});

/* ---- Setup ---- */

async function openRepositoriesStep() {
  fireEvent.click(await screen.findByRole("button", { name: /Continue/ }));
  await screen.findByRole("heading", { name: "Enable auto-review" });
}
const switches = () =>
  screen.getAllByRole("switch", { name: /^Auto-review / }).map((s) => s.getAttribute("aria-checked"));

it("reopens Setup on the saved auto-review choices and changes nothing by itself", async () => {
  answer("repos:list", [repo("prunae"), repo("ember", true), repo("infra", true)]);
  show(<OverviewView />);
  fireEvent.click(await screen.findByRole("button", { name: "Setup" }));
  await openRepositoriesStep();
  expect(switches()).toEqual(["false", "true", "true"]);
  // Prunae only knows the pull requests it reviewed, so it claims no number of open ones.
  expect(text()).not.toContain("open pull");

  await click(screen.getByRole("button", { name: "Enable auto-review on 2 repositories" }));
  expect(api.calls).toEqual([]);
});

it("suggests the first two repositories in Setup while none has auto-review", async () => {
  answer("endpoints:list", []);
  answer("endpoints:getModelRoles", null);
  show(<OverviewView />);
  await openRepositoriesStep();
  expect(switches()).toEqual(["true", "true", "false"]);
});

it("runs the model roles on the default model picked in Setup", async () => {
  answer("endpoints:list", []);
  answer("endpoints:getModelRoles", null);
  api.refused.add("endpoints:setModelRoles");
  show(<OverviewView />);
  await screen.findByRole("heading", { name: "Connect an LLM endpoint" });
  fireEvent.click(screen.getAllByRole("radio", { name: /deepseek-v4\.1-flash(?!-)/ })[0]!);
  await openRepositoriesStep();
  const finish = screen.getByRole("button", { name: /Enable auto-review on/ });
  await click(finish);
  expect(sent("endpoints:create")).toHaveLength(1);
  expect(await screen.findByText("Could not save the default model")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Enable auto-review" })).toBeTruthy();

  api.refused.clear();
  await click(finish);
  const saved = sent("endpoints:setModelRoles").at(-1)?.roles as Doc[];
  expect(saved.map((r) => [r.role, r.endpointId])).toEqual(ROLES.map((role) => [role, "ep_new"]));
  expect(new Set(saved.slice(0, 3).map((r) => r.model))).toEqual(new Set(["deepseek-v4.1-flash"]));
});

const pickPlan = (label: string) => fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${label} plan`) }));
async function finishSetup() {
  await openRepositoriesStep();
  await click(screen.getByRole("button", { name: /Enable auto-review on|Finish setup/ }));
}

it("saves a plan changed in Setup on the endpoint in use, and only that", async () => {
  answer("repos:list", [repo("prunae", true)]);
  answer("endpoints:list", [endpoint("ep1", { name: "OpenDesign Cloud · Pro" }), endpoint("ep2", { name: "Backup" })]);
  api.refused.add("endpoints:update");
  show(<OverviewView />);
  fireEvent.click(await screen.findByRole("button", { name: "Setup" }));
  pickPlan("Max");
  await finishSetup();
  expect(await screen.findByText("Could not change the plan")).toBeTruthy();
  expect(text()).not.toContain("Saved endpoint");

  api.refused.clear();
  await click(screen.getByRole("button", { name: /Enable auto-review on/ }));
  // No cap: the API takes the one of the plan.
  expect(sent("endpoints:update").at(-1)).toEqual({ endpointId: "ep1", planId: "max", name: "OpenDesign Cloud · Max" });
  expect(api.calls.every(([ref]) => ref === "endpoints:update")).toBe(true);
  expect(await screen.findByText(/^Saved endpoint/)).toBeTruthy();
});

it("keeps a custom endpoint name when Setup changes the plan", async () => {
  answer("repos:list", [repo("prunae", true)]);
  show(<OverviewView />);
  fireEvent.click(await screen.findByRole("button", { name: "Setup" }));
  pickPlan("Go");
  await finishSetup();
  expect(api.calls).toEqual([["endpoints:update", { endpointId: "ep1", planId: "go" }]]);
});

it("leaves the saved plan alone when Setup only showed its own default", async () => {
  // Reviews have no role yet, so the form starts on its default plan (Plus), not on the saved one (Pro).
  answer("repos:list", [repo("prunae", true)]);
  answer("endpoints:getModelRoles", null);
  show(<OverviewView />);
  fireEvent.click(await screen.findByRole("button", { name: "Setup" }));
  await finishSetup();
  expect(sent("endpoints:update")).toEqual([]);
});

/* ---- Model roles ---- */

const roleSelect = (label: string) => screen.findByRole("combobox", { name: `${label} endpoint` });
async function route(label: string, name: string) {
  fireEvent.click(await roleSelect(label));
  await click(await screen.findByRole("option", { name }));
}

it("goes back to the saved role and says so when the API refuses a change", async () => {
  api.refused.add("endpoints:setModelRoles");
  show(<CostsModelsView />);
  await route("Review", "Backup");
  expect(await screen.findByText("refused by the API")).toBeTruthy();
  expect(text()).not.toContain("Review routed to");
  expect((await roleSelect("Review")).textContent).toContain("ep1");

  // The refused change does not travel with the next one.
  api.refused.clear();
  await route("Chat", "Backup");
  const saved = sent("endpoints:setModelRoles").at(-1)?.roles as Doc[];
  expect(saved.map((r) => r.endpointId)).toEqual(["ep1", "ep1", "ep2", "ep1"]);
  expect(await screen.findByText(/^Chat routed to Backup/)).toBeTruthy();
});

it("locks the roles while the saved ones are unknown, instead of saving defaults over them", async () => {
  answer("endpoints:getModelRoles", new Error("roles query failed"));
  show(<CostsModelsView />);
  const select = await roleSelect("Chat");
  expect(select.hasAttribute("disabled")).toBe(true);
  expect(text()).toContain("roles query failed");
  fireEvent.click(select);
  expect(screen.queryByRole("option", { name: "Backup" })).toBeNull();
});

/* ---- Costs ---- */

it("shows no spend or allowance figure before the data arrives", async () => {
  api.answers.delete("reviews:listByRepo");
  show(<CostsModelsView />);
  const spend = await screen.findByRole("region", { name: "Spend breakdown" });
  expect(spend.textContent).toContain("Loading spend…");
  expect(text()).not.toMatch(/\$0\.00|No LLM calls recorded/);
  expect(text()).toContain("Loading usage…");
});

it("counts reasoning tokens once, as part of the output", () => {
  const doc = review("r", { totalInputTokens: 100_000, totalOutputTokens: 20_000, totalReasoningTokens: 15_000 });
  render(<DiagnosticsPanel detail={detailOf(doc)} />);
  expect(text()).toContain("120,000 billed tokens");
  const stage = {
    stage: "critique",
    models: ["m"],
    calls: 1,
    inputTokens: 100_000,
    cachedInputTokens: 0,
    outputTokens: 20_000,
    reasoningTokens: 15_000,
    estimatedUsd: 0,
    estimatedPlanCredits: 0,
  };
  expect(spendFromReviews([{ reviewId: "r", stages: [stage] }] as never)[0]?.tokens).toBe(120_000);
});

/* ---- Profile ---- */

it("puts the saved globs back in the box on Revert, and keeps blank lines while typing", async () => {
  answer("profiles:getOrgDefaults", { values: { "paths.ignore": ["docs/**"] }, repoFileOverrides: "behavior" });
  show(<OrgReviewDefaults />);
  const box = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Ignored paths" });
  fireEvent.change(box(), { target: { value: "docs/**\n" } });
  expect(box().value).toBe("docs/**\n");
  fireEvent.change(box(), { target: { value: "docs/**\nsrc/**" } });
  fireEvent.click(screen.getByRole("button", { name: "Revert" }));
  expect(box().value).toBe("docs/**");
});

/* ---- Reviews ---- */

const selected = () => document.querySelector('[id^="review-option-"][aria-current="true"]')?.id;
const openTitle = async () => (await screen.findByRole("region", { name: "Review detail" })).textContent;
function answerDetails(docs: Doc[]) {
  const details = new Map(docs.map((doc) => [doc._id, { review: doc, parts: [], findings: [] }]));
  answer("reviews:get", ({ reviewId }) => details.get(reviewId as string) ?? null);
}
const listFor = (docs: Doc[]) =>
  answer("reviews:listByRepo", ({ repoId }) => (repoId === "prunae" ? docs : NO_REVIEWS));

it("keeps the open review open when a newer one arrives", async () => {
  const old = review("old");
  const fresh = review("fresh", { status: "queued", verdict: undefined, startedAt: now });
  answerDetails([old, fresh]);
  listFor([old]);
  const page = () => (
    <Page>
      <ReviewsView />
    </Page>
  );
  const view = render(page());
  await waitFor(() => expect(selected()).toBe("review-option-old"));
  listFor([fresh, old]);
  await act(async () => view.rerender(page()));
  expect(document.querySelectorAll('[id^="review-option-"]')).toHaveLength(2);
  expect(selected()).toBe("review-option-old");
});

it("opens a linked review the list does not have, or says it was not found", async () => {
  const listed = review("listed");
  answerDetails([listed, review("ancient")]);
  listFor([listed]);
  window.history.replaceState(null, "", "/#/reviews?review=ancient");
  show(<ReviewsView />);
  await waitFor(async () => expect(await openTitle()).toContain("Title of ancient"));
  await click(document.getElementById("review-option-listed")!);
  expect(await openTitle()).toContain("Title of listed");
  expect(window.location.hash).toBe("#/reviews");
  cleanup();

  window.history.replaceState(null, "", "/#/reviews?review=gone");
  show(<ReviewsView />);
  await waitFor(async () => expect(await openTitle()).toContain("This review was not found"));
});

it("tells an API error and a list still loading from an empty workspace", async () => {
  const views = [<ReviewsView key="v" />, <RepositoriesView key="r" />, <OverviewView key="o" />];
  answer("repos:list", new Error("not a member"));
  for (const view of views) {
    show(view);
    expect(text()).toContain("not a member");
    expect(text()).not.toMatch(/No reviews yet|No repositories yet|Nothing needs you/);
    cleanup();
  }
  answer("repos:list", [repo("prunae", true)]);
  api.answers.delete("reviews:listByRepo");
  show(<ReviewsView />);
  expect(text()).not.toContain("No reviews yet");
  cleanup();
  show(<OverviewView />);
  expect(text()).toContain("Loading reviews…");
  expect(text()).not.toContain("Nothing needs you");
});

it.each([
  ["failed", { status: "failed", verdict: undefined, filesChanged: 14, filesReviewed: 2 }, [part("failed")]],
  ["canceled", { status: "canceled", verdict: undefined, filesChanged: 14, filesReviewed: 2 }, []],
  ["partial", { verdict: "partial", filesChanged: 14, filesReviewed: 2 }, [part("completed"), part("failed")]],
])("claims no full coverage for a %s review", (_name, patch, parts) => {
  const detail = detailOf(review("r", patch), parts);
  show(
    <>
      <FindingsInspector detail={detail} onFeedback={async () => true} />
      <DiagnosticsPanel detail={detail} />
    </>,
  );
  expect(text()).not.toMatch(/worth a comment|Every changed file was reviewed|No stage left work out/);
  expect(text()).toContain("2 of 14 files reviewed");
  expect(text()).toContain("2 of 14 changed files reviewed");
});

it("still says a complete review found nothing and covered everything", () => {
  const detail = detailOf(review("r"), [part("completed")]);
  show(
    <>
      <FindingsInspector detail={detail} onFeedback={async () => true} />
      <DiagnosticsPanel detail={detail} />
    </>,
  );
  for (const claim of ["worth a comment", "Every changed file was reviewed", "No stage left work out"]) {
    expect(text()).toContain(claim);
  }
});

it("shows an issue under its strongest location, with the vote given on any of them", () => {
  const finding = (id: string, severity: string, patch: Doc = {}): Doc => ({
    _id: id,
    path: `src/${id}.ts`,
    line: 10,
    severity,
    category: "correctness",
    confidence: 0.9,
    title: "Same issue",
    body: "It breaks.",
    status: "posted",
    publication: "inline",
    groupKey: "k",
    githubCommentId: 77,
    ...patch,
  });
  const inspect = (findings: Doc[]) => (
    <Page>
      <FindingsInspector detail={detailOf(review("r"), [], findings)} onFeedback={async () => true} />
    </Page>
  );
  const view = render(inspect([finding("weak", "medium"), finding("strong", "critical")]));
  expect(screen.getAllByRole("region", { name: / findings$/ })).toHaveLength(1);
  expect(within(screen.getByRole("region", { name: "Critical findings" })).getAllByRole("listitem")).toHaveLength(1);

  // The server dismissed both and kept the one vote on the weaker location.
  view.rerender(
    inspect([
      finding("weak", "medium", { status: "dismissed", feedback: "dismiss" }),
      finding("strong", "critical", { status: "dismissed" }),
    ]),
  );
  const dismissed = screen.getByRole("region", { name: "Dismissed findings" });
  expect(within(dismissed).getAllByRole("listitem")).toHaveLength(1);
  fireEvent.click(within(dismissed).getByRole("button", { name: /^Same issue/ }));
  expect(within(dismissed).getByRole("button", { name: "Mark helpful" })).toBeTruthy();
});
