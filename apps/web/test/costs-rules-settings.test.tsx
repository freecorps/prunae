import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { PREVIEW_SESSION } from "../src/lib/session.ts";
import {
  allowanceGauges,
  formatCredits,
  formatResetIn,
  validateBaseUrl,
  validateSecretRef,
  type EndpointRow,
} from "../src/lib/use-costs-data.ts";
import { deriveRuleStatus, validatePathGlob } from "../src/lib/use-rules-data.ts";
import { renderApp, useCleanPage } from "./helpers.tsx";

function openView(view: "costs" | "rules" | "settings") {
  window.history.replaceState(null, "", `/#/${view}`);
  return renderApp({ initialSession: PREVIEW_SESSION });
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/* -------------------------------------------------------------------------------------------------------------------
 * Costs & Models
 * ----------------------------------------------------------------------------------------------------------------- */

describe("costs & models: endpoint dialog", () => {
  useCleanPage();

  const endpointRows = () => within(screen.getByRole("table", { name: "LLM endpoints" })).getAllByRole("row");
  const openDialog = async () => {
    openView("costs");
    fireEvent.click(await screen.findByRole("button", { name: "Add endpoint" }));
    return screen.getByRole("dialog", { name: "Add endpoint" });
  };
  const field = (dialog: HTMLElement, label: string) => within(dialog).getByLabelText(label) as HTMLInputElement;

  it("auto-fills concurrency, headroom and the name from the OpenDesign Cloud plan presets", async () => {
    const dialog = await openDialog();

    expect((within(dialog).getByRole("radio", { name: "OpenDesign Cloud" }) as HTMLInputElement).checked).toBe(true);
    expect(field(dialog, "Name").value).toBe("OpenDesign Cloud · Go");
    expect(field(dialog, "Concurrency cap").value).toBe("10");
    expect(field(dialog, "Chat headroom").value).toBe("2");
    expect(field(dialog, "Secret name").value).toBe("OPENDESIGN_API_KEY");

    const expected: [string, string][] = [
      ["Plus", "20"],
      ["Pro", "30"],
      ["Max", "50"],
      ["Go", "10"],
    ];
    for (const [plan, cap] of expected) {
      fireEvent.click(within(dialog).getByRole("radio", { name: plan }));
      expect(field(dialog, "Concurrency cap").value).toBe(cap);
      expect(field(dialog, "Chat headroom").value).toBe("2");
      expect(field(dialog, "Name").value).toBe(`OpenDesign Cloud · ${plan}`);
      expect(within(dialog).getByTestId("lane-preview").textContent).toBe(
        `${Number(cap) - 2} review slots · 2 reserved for @prunae chat`,
      );
    }

    // Switching provider swaps the preset base URL, secret name and cap; the plan picker goes away.
    fireEvent.click(within(dialog).getByRole("radio", { name: "Anthropic" }));
    expect(field(dialog, "Base URL").value).toBe("https://api.anthropic.com/v1");
    expect(field(dialog, "Secret name").value).toBe("ANTHROPIC_API_KEY");
    expect(field(dialog, "Concurrency cap").value).toBe("8");
    expect(within(dialog).queryByRole("radio", { name: "Plus" })).toBeNull();
  });

  it("rejects raw API keys and plain-http URLs before calling the API, then adds a valid endpoint", async () => {
    const dialog = await openDialog();

    fireEvent.click(within(dialog).getByRole("radio", { name: "Plus" }));
    fireEvent.change(field(dialog, "Secret name"), { target: { value: "sk-live-4f9a8c2e7b1d4a6f9e3c0b2a" } });
    fireEvent.change(field(dialog, "Base URL"), { target: { value: "http://amr-link.open-design.ai/v1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add endpoint" }));

    const alerts = within(dialog)
      .getAllByRole("alert")
      .map((a) => a.textContent);
    expect(alerts).toContain(
      "This looks like a raw API key. Store it as a Worker secret and enter the secret's name instead.",
    );
    expect(alerts).toContain("The base URL must use https://.");
    expect(field(dialog, "Secret name").getAttribute("aria-invalid")).toBe("true");
    expect(await screen.findByText("Check the highlighted fields")).toBeTruthy();
    // The raw value is never echoed back.
    expect(dialog.textContent).not.toContain("sk-live-4f9a8c2e7b1d4a6f9e3c0b2a");

    fireEvent.change(field(dialog, "Secret name"), { target: { value: "OPENDESIGN_PLUS_KEY" } });
    fireEvent.change(field(dialog, "Base URL"), { target: { value: "https://amr-link.open-design.ai/v1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add endpoint" }));

    expect(await screen.findByText("Added OpenDesign Cloud · Plus")).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add endpoint" })).toBeNull());
    // Header row + the three preview endpoints + the new one.
    expect(endpointRows()).toHaveLength(5);
    const table = screen.getByRole("table", { name: "LLM endpoints" });
    const added = within(table).getByText("OpenDesign Cloud · Plus").closest("tr");
    expect(added?.textContent).toContain("OPEN…_KEY");
    expect(added?.textContent).toContain("18 / 2");
    // A second Plus plan gets its own allowance panel.
    expect(screen.getByRole("region", { name: "OpenDesign Cloud · Plus allowance" })).toBeTruthy();
  });

  it("validates secret references and base URLs the way the API does", () => {
    expect(validateSecretRef("OPENAI_API_KEY")).toBeNull();
    expect(validateSecretRef("AI_GATEWAY_TOKEN")).toBeNull();
    expect(validateSecretRef("od-9f8e7d6c5b4a3f2e1d0c")).toMatch(/raw API key/);
    expect(validateSecretRef("openai_api_key")).toMatch(/UPPER_SNAKE_CASE/);
    expect(validateSecretRef("OPENAI_SECRET")).toMatch(/_API_KEY, _KEY or _TOKEN/);
    expect(validateSecretRef("GITHUB_APP_KEY")).toMatch(/reserved/);
    expect(validateSecretRef("")).not.toBeNull();
    expect(validateSecretRef("", { allowEmpty: true })).toBeNull();

    expect(validateBaseUrl("https://api.openai.com/v1")).toBeNull();
    expect(validateBaseUrl("https://gateway.ai.cloudflare.com/v1/{accountId}/{gatewayId}/compat")).toMatch(
      /placeholders/,
    );
    expect(validateBaseUrl("https://user:pass@llm.example.com")).toMatch(/credentials/);
    expect(validateBaseUrl("llm.example.com")).toMatch(/absolute URL/);
  });
});

describe("costs & models: allowance and spend", () => {
  useCleanPage();

  it("formats the rolling 5h window and the plan-aligned 7d cycle with lane concurrency", async () => {
    openView("costs");
    const panel = await screen.findByRole("region", { name: "OpenDesign Cloud · Pro allowance" });
    expect(panel.textContent).toContain("Estimated from Prunae usage ledger");
    expect(panel.textContent).toContain("Pro plan");

    const five = within(panel).getByTestId("gauge-fiveHour");
    expect(five.textContent).toContain("5-hour window");
    expect(five.textContent).toContain("Rolling 5 hours");
    expect(five.textContent).toContain("38%");
    expect(five.textContent).toContain("6.84 cr / 18.0 cr");
    expect(five.textContent).toContain("$13.68 · 214 calls");
    const fiveMeter = within(panel).getByRole("meter", { name: "5-hour window allowance" });
    expect(fiveMeter.getAttribute("aria-valuetext")).toBe("6.84 cr of 18.0 cr (38%)");

    const seven = within(panel).getByTestId("gauge-sevenDay");
    expect(seven.textContent).toContain("7-day cycle");
    expect(seven.textContent).toContain("40%");
    expect(seven.textContent).toContain("71.2 cr / 180.0 cr");
    expect(seven.textContent).toContain("resets in 3d 18h");
    expect(seven.textContent).toContain("Aligned to plan start");
    expect(seven.textContent).toContain("$142.40 · 2,310 calls");

    const lanes = within(panel).getByTestId("lane-summary");
    expect(lanes.textContent).toBe("28 review2 reserved for chat");
  });

  it("breaks spend down by review stage and by model", async () => {
    openView("costs");
    const section = await screen.findByRole("region", { name: "Spend breakdown" });
    expect(section.textContent).toContain("Last 7 days · $156.80 · 86.2 cr · 2,351 calls");

    const byStage = within(section).getByRole("table", { name: "Spend by stage table" });
    const stageRows = within(byStage)
      .getAllByRole("row")
      .slice(1)
      .map((row) => [...row.children].map((c) => c.textContent));
    expect(stageRows).toEqual([
      ["Review parts", "59%", "$92.00", "50.8 cr", "1,304"],
      ["Critique", "20%", "$31.70", "15.8 cr", "512"],
      ["System pass", "12%", "$18.20", "9.10 cr", "96"],
      ["Chat", "6%", "$8.80", "8.80 cr", "141"],
      ["Walkthrough", "4%", "$6.10", "1.65 cr", "298"],
    ]);

    fireEvent.click(within(section).getByRole("button", { name: /Model/ }));
    expect(within(section).getByRole("button", { name: /Model/ }).getAttribute("aria-pressed")).toBe("true");
    const byModel = within(section).getByRole("table", { name: "Spend by model table" });
    const models = within(byModel)
      .getAllByRole("rowheader")
      .map((cell) => cell.textContent);
    expect(models).toEqual(["deepseek-v4.1-flash", "claude-sonnet-5-5", "deepseek-v4.1-flash-eco"]);
    expect(byModel.textContent).toContain("$132.30");
  });

  it("marks the mechanical role with reasoning_effort none", async () => {
    openView("costs");
    const roles = await screen.findByRole("table", { name: "Model roles" });
    const mechanical = roles.querySelector('[data-role="mechanical"]');
    expect(mechanical?.textContent).toContain('reasoning_effort: "none"');
    expect((within(roles).getByLabelText("Mechanical model") as HTMLInputElement).value).toBe(
      "deepseek-v4.1-flash-eco",
    );
    expect(mechanical?.textContent).toContain("0.27×");
    expect(roles.querySelector('[data-role="review"]')?.textContent).toContain("thinking · high");
  });

  it("computes gauges and countdowns from ledger windows", () => {
    const now = Date.UTC(2026, 11, 16, 12);
    const endpoint = {
      planId: "max",
      lanes: { chat: 50, review: 48, background: 48 },
    } as unknown as EndpointRow;
    const totals = { calls: 3, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
    const [five, seven] = allowanceGauges(endpoint, {
      endpointId: "ep",
      now,
      fiveHour: { start: now - 5 * HOUR, end: now, ...totals, estimatedUsd: 90, estimatedPlanCredits: 45 },
      sevenDay: {
        start: now - DAY,
        end: now + 6 * DAY,
        aligned: true,
        ...totals,
        estimatedUsd: 3,
        estimatedPlanCredits: 1.5,
      },
    });
    // Over the limit clamps to a full gauge; the aligned cycle resets at its end.
    expect(five?.ratio).toBe(1);
    expect(five?.resetsAt).toBeUndefined();
    expect(seven?.ratio).toBeCloseTo(0.005);
    expect(seven?.resetsAt).toBe(now + 6 * DAY);
    expect(allowanceGauges({ ...endpoint, planId: undefined } as unknown as EndpointRow, undefined)).toEqual([]);

    expect(formatResetIn(now + 12 * MINUTE, now)).toBe("resets in 12m");
    expect(formatResetIn(now + 2 * HOUR + 14 * MINUTE, now)).toBe("resets in 2h 14m");
    expect(formatResetIn(now + 3 * DAY + 4 * HOUR, now)).toBe("resets in 3d 4h");
    expect(formatCredits(0.384)).toBe("0.38 cr");
    expect(formatCredits(6.84)).toBe("6.84 cr");
    expect(formatCredits(71.24)).toBe("71.2 cr");
  });
});

/* -------------------------------------------------------------------------------------------------------------------
 * Learned rules
 * ----------------------------------------------------------------------------------------------------------------- */

describe("learned rules governance", () => {
  useCleanPage();

  const statusFilter = (label: string) =>
    within(screen.getByRole("group", { name: "Filter rules by status" })).getByRole("button", {
      name: new RegExp(`^${label}`),
    });
  const pendingCards = () => {
    const section = screen.queryByRole("region", { name: "Pending proposals" });
    return section ? within(section).queryAllByRole("listitem") : [];
  };
  const rulesTable = () => screen.getByRole("table", { name: "Rules" });
  const ruleRows = () => within(rulesTable()).getAllByRole("row").slice(1);

  it("approves a pending proposal into the active rules with a toast", async () => {
    openView("rules");
    await screen.findByRole("heading", { level: 1, name: "Rules" });
    expect(pendingCards()).toHaveLength(2);
    expect(statusFilter("Pending proposals").textContent).toContain("2");

    fireEvent.click(screen.getByRole("button", { name: /^Approve proposal: Never flag `ctx\.db` reads/ }));
    expect(await screen.findByText("Rule approved")).toBeTruthy();
    await waitFor(() => expect(pendingCards()).toHaveLength(1));

    const approved = ruleRows().find((row) => row.textContent?.includes("Never flag `ctx.db` reads"));
    expect(approved).toBeTruthy();
    expect(approved?.textContent).toContain("apps/api/ember/**");
    expect(approved?.textContent).toContain("feedback");
    const toggle = within(approved as HTMLElement).getByRole("switch");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(statusFilter("Active").textContent).toContain("5");
  });

  it("rejects a proposal and approves another one with edits", async () => {
    openView("rules");
    await screen.findByRole("heading", { level: 1, name: "Rules" });

    fireEvent.click(screen.getByRole("button", { name: /^Reject proposal: Never flag/ }));
    expect(await screen.findByText("Proposal rejected")).toBeTruthy();
    await waitFor(() => expect(pendingCards()).toHaveLength(1));

    fireEvent.click(screen.getByRole("button", { name: /^Edit proposal: Flag migrations/ }));
    const dialog = screen.getByRole("dialog", { name: "Review proposal" });
    fireEvent.change(within(dialog).getByLabelText("Path glob"), { target: { value: "migrations/**/*.sql" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve rule" }));

    expect(await screen.findByText("Rule approved with edits")).toBeTruthy();
    await waitFor(() => expect(pendingCards()).toHaveLength(0));
    expect(screen.getByText(/No proposals waiting/)).toBeTruthy();
    const row = ruleRows().find((r) => r.textContent?.includes("Flag migrations"));
    expect(row?.textContent).toContain("migrations/**/*.sql");
    expect(row?.textContent).toContain("peer-recall");
  });

  it("creates a manual rule after validating its text and glob", async () => {
    openView("rules");
    fireEvent.click(await screen.findByRole("button", { name: "New rule" }));
    const dialog = screen.getByRole("dialog", { name: "New rule" });

    fireEvent.change(within(dialog).getByLabelText("Rule"), { target: { value: "Too short" } });
    fireEvent.change(within(dialog).getByLabelText("Path glob"), { target: { value: "/src/api/**" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create rule" }));
    const alerts = within(dialog)
      .getAllByRole("alert")
      .map((a) => a.textContent);
    expect(alerts).toEqual([
      "Describe the rule in at least 12 characters.",
      "Use a repository-relative glob, e.g. src/api/**.",
    ]);

    fireEvent.change(within(dialog).getByLabelText("Rule"), {
      target: { value: "Flag SQL built by string concatenation in request handlers." },
    });
    fireEvent.change(within(dialog).getByLabelText("Path glob"), { target: { value: "src/api/**" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create rule" }));

    expect(await screen.findByText("Rule created")).toBeTruthy();
    const row = ruleRows().find((r) => r.textContent?.includes("Flag SQL built by string concatenation"));
    expect(row?.textContent).toContain("manual");
    expect(row?.textContent).toContain("src/api/**");
    expect(row?.querySelector('[data-stat="hits"]')?.textContent).toBe("0");
    expect(row?.textContent).toContain("no signal");
  });

  it("toggles a rule off and filters by status and source", async () => {
    openView("rules");
    await screen.findByRole("heading", { level: 1, name: "Rules" });

    const secrets = screen.getByRole("switch", { name: /^Active: Raw API keys/ });
    expect(secrets.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(secrets);
    expect(await screen.findByText("Rule disabled")).toBeTruthy();
    expect(screen.getByRole("switch", { name: /^Active: Raw API keys/ }).getAttribute("aria-checked")).toBe("false");

    fireEvent.click(statusFilter("Disabled"));
    expect(statusFilter("Disabled").getAttribute("aria-pressed")).toBe("true");
    expect(ruleRows()).toHaveLength(2);
    expect(screen.queryByRole("region", { name: "Pending proposals" })).toBeNull();

    fireEvent.click(statusFilter("Active"));
    expect(ruleRows()).toHaveLength(3);
    expect(rulesTable().textContent).not.toContain("Raw API keys");

    fireEvent.click(statusFilter("Pending proposals"));
    expect(pendingCards()).toHaveLength(2);
    expect(screen.queryByRole("table", { name: "Rules" })).toBeNull();

    // ←/→ move between filters from the keyboard.
    fireEvent.keyDown(statusFilter("Pending proposals"), { key: "ArrowLeft" });
    expect(statusFilter("All").getAttribute("aria-pressed")).toBe("true");

    const sources = screen.getByRole("group", { name: "Filter rules by source" });
    fireEvent.click(within(sources).getByRole("button", { name: "peer-recall" }));
    expect(statusFilter("All").textContent).toContain("2");
    await waitFor(() => expect(pendingCards()).toHaveLength(1));
    expect(ruleRows()).toHaveLength(1);
    expect(ruleRows()[0]?.textContent).toContain("Miniflare");
  });

  it("derives governance state and validates globs", () => {
    const base = { createdAt: 1, updatedAt: 1 };
    expect(deriveRuleStatus({ ...base, active: true, source: "feedback" })).toBe("active");
    expect(deriveRuleStatus({ ...base, active: false, source: "feedback" })).toBe("pending");
    expect(deriveRuleStatus({ ...base, active: false, source: "manual" })).toBe("disabled");
    expect(deriveRuleStatus({ createdAt: 1, updatedAt: 2, active: false, source: "peer-recall" })).toBe("disabled");
    expect(deriveRuleStatus({ ...base, active: false, source: "feedback", status: "active" })).toBe("active");

    expect(validatePathGlob("")).toBeNull();
    expect(validatePathGlob("src/**/*.ts")).toBeNull();
    expect(validatePathGlob("src/ api")).toMatch(/spaces/);
    expect(validatePathGlob("../secrets/**")).toMatch(/climb/);
  });
});

/* -------------------------------------------------------------------------------------------------------------------
 * Settings
 * ----------------------------------------------------------------------------------------------------------------- */

describe("workspace settings", () => {
  useCleanPage();

  const stored = () =>
    JSON.parse(localStorage.getItem("prunae-workspace-settings:org_freecorps") ?? "{}") as Record<string, unknown>;

  it("renders the GitHub App summary, shortcuts and toggles review defaults", async () => {
    openView("settings");
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();

    const app = screen.getByRole("region", { name: "GitHub App" });
    expect(app.textContent).toContain("@prunae");
    expect(app.textContent).toContain("prunae[bot]");
    expect(app.textContent).toContain("/webhooks/github");
    expect(app.textContent).toContain("org:freecorps");

    const shortcuts = screen.getByRole("region", { name: "Keyboard shortcuts" });
    expect(shortcuts.textContent).toContain("Command palette");
    expect(shortcuts.textContent).toContain("Costs & Models");

    const budget = screen.getByRole("group", { name: "Default review budget" });
    expect(within(budget).getByRole("button", { name: "300 seconds" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(budget).getByRole("button", { name: "600 seconds" }));
    expect(within(budget).getByRole("button", { name: "600 seconds" }).getAttribute("aria-pressed")).toBe("true");
    expect(stored().budgetSeconds).toBe(600);

    const drafts = screen.getByRole("switch", { name: "Review draft pull requests" });
    expect(drafts.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(drafts);
    expect(screen.getByRole("switch", { name: "Review draft pull requests" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(stored().reviewDrafts).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(await screen.findByText("Review defaults reset")).toBeTruthy();
    expect(within(budget).getByRole("button", { name: "300 seconds" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("switch", { name: "Review draft pull requests" }).getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(localStorage.getItem("prunae-workspace-settings:org_freecorps")).toBeNull();
  });

  it("switches between light and dark appearance", async () => {
    openView("settings");
    const theme = await screen.findByRole("group", { name: "Theme" });
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    fireEvent.click(within(theme).getByRole("button", { name: /Light/ }));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(within(theme).getByRole("button", { name: /Light/ }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(within(theme).getByRole("button", { name: /Dark/ }));
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });
});
