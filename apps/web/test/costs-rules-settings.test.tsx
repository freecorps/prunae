import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { COST_SETTING_KEYS } from "@freecorps/prunae-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { PREVIEW_SESSION } from "../src/lib/session.ts";
import {
  allowanceGauges,
  formatCredits,
  formatResetIn,
  toCreateArgs,
  toUpdateArgs,
  validateBaseUrl,
  validateSecretRef,
  type EndpointRow,
} from "../src/lib/use-costs-data.ts";
import { deriveRuleStatus, validatePathGlob } from "../src/lib/use-rules-data.ts";
import { EndpointsTable } from "../src/components/costs/endpoints-table.tsx";
import { CodeIndexManager, type CodeIndexRow } from "../src/components/settings/code-index-settings.tsx";
import { DigestEmailForm, type DigestEmailState } from "../src/components/settings/digest-email-settings.tsx";
import { TokenManager } from "../src/components/settings/local-review-tokens.tsx";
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
    // The first render of the view loads its chunk; on a cold CI runner that alone can take longer than 1 s.
    fireEvent.click(await screen.findByRole("button", { name: "Add endpoint" }, { timeout: 5_000 }));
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

  it("sets up a RouterPlus Pass with monthly allowance, a fixed model and plan-specific lanes", async () => {
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole("radio", { name: "RouterPlus" }));
    expect(field(dialog, "Secret name").value).toBe("ROUTERPLUS_API_KEY");
    expect(field(dialog, "Base URL").value).toBe("https://api.routerplus.com/v1");
    expect(field(dialog, "Base URL").readOnly).toBe(true);
    expect(field(dialog, "Concurrency cap").value).toBe("5");
    expect(field(dialog, "Chat headroom").value).toBe("1");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Pass Max" }));
    expect(field(dialog, "Concurrency cap").value).toBe("20");
    fireEvent.click(within(dialog).getByRole("radio", { name: "Pass Plus" }));
    expect(field(dialog, "Name").value).toBe("RouterPlus · Pass Plus");
    expect(field(dialog, "Concurrency cap").value).toBe("10");
    expect(field(dialog, "Chat headroom").value).toBe("2");
    fireEvent.click(within(dialog).getByRole("switch", { name: /organization reviews/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add endpoint" }));
    const panel = await screen.findByRole("region", { name: "RouterPlus · Pass Plus allowance" });
    expect(within(panel).getAllByRole("meter")).toHaveLength(1);
    expect(panel.textContent).toContain("$0.00 / $260.00");
    expect(within(panel).getByRole("meter").getAttribute("aria-valuetext")).toContain("$0.00 of $260.00");
    expect(screen.getAllByText("DeepSeek V4.1 Flash 1214").length).toBeGreaterThanOrEqual(2);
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

  it("asks for the chat headroom instead of saving a blank one as zero", async () => {
    const dialog = await openDialog();
    fireEvent.change(field(dialog, "Chat headroom"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add endpoint" }));
    expect(field(dialog, "Chat headroom").getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("dialog", { name: "Add endpoint" })).toBeTruthy();
  });

  it("offers a fallback endpoint and sends it, or clears it, with the endpoint", async () => {
    const dialog = await openDialog();
    expect(within(dialog).getByRole("combobox", { name: "Fallback endpoint" }).textContent).toContain("None");
    const input = {
      name: "Go",
      provider: "opendesign" as const,
      secretRef: "OPENDESIGN_GO_API_KEY",
      baseUrl: "https://amr-link.open-design.ai/v1",
      maxConcurrency: 10,
      headroomSlots: 1,
      enabled: true,
    };
    expect(toCreateArgs({ ...input, fallbackEndpointId: "ep_pro" })).toMatchObject({ fallbackEndpointId: "ep_pro" });
    expect(toCreateArgs(input)).not.toHaveProperty("fallbackEndpointId");
    expect(toUpdateArgs("ep_go", input)).toMatchObject({ fallbackEndpointId: null });
  });

  it("shows a spent plan quota with its reset time and lets it be cleared", async () => {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const row = (id: string, extra: Partial<EndpointRow> = {}): EndpointRow => ({
      id,
      name: `Plan ${id.toUpperCase()}`,
      provider: "opendesign",
      providerLabel: "OpenDesign Cloud",
      baseUrl: "https://amr-link.open-design.ai/v1",
      secretRefHint: "OPEN…_KEY",
      hasSecretRef: true,
      maxConcurrency: 10,
      headroomSlots: 1,
      costScale: 1,
      enabled: true,
      updatedAt: now,
      lanes: { chat: 10, review: 9, background: 9 },
      ...extra,
    });
    const cleared: string[] = [];
    render(
      <EndpointsTable
        endpoints={[
          row("pro", { fallbackEndpointId: "go", exhaustedUntil: now + 2 * HOUR }),
          row("go", { exhaustedUntil: now - MINUTE }),
        ]}
        usage={{}}
        loading={false}
        emptyLabel="none"
        now={now}
        onEdit={() => {}}
        onToggle={async () => ({ ok: true })}
        onRemove={async () => ({ ok: true })}
        onClearExhausted={async (id) => {
          cleared.push(id);
          return { ok: true };
        }}
      />,
    );
    const spent = screen.getAllByTestId("quota-spent");
    // Only the live mark shows; an expired one is ignored.
    expect(spent).toHaveLength(1);
    expect(spent[0]!.textContent).toMatch(/Quota spent until/);
    expect(screen.getByText(/Falls back to/).textContent).toBe("Falls back to Plan GO");
    fireEvent.click(within(spent[0]!).getByRole("button", { name: "Use it now" }));
    await waitFor(() => expect(cleared).toEqual(["pro"]));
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

  it("formats the plan-aligned 7d cycle with lane concurrency", async () => {
    openView("costs");
    const panel = await screen.findByRole("region", { name: "OpenDesign Cloud · Pro allowance" });
    expect(panel.textContent).toContain("Estimated from Prunae usage ledger");
    expect(panel.textContent).toContain("Pro plan");

    // Only the Go plan has a 5-hour window.
    expect(within(panel).queryByTestId("gauge-fiveHour")).toBeNull();
    const meter = within(panel).getByRole("meter", { name: "7-day cycle allowance" });
    expect(meter.getAttribute("aria-valuetext")).toBe("71.2 cr of 107.0 cr (67%)");

    const seven = within(panel).getByTestId("gauge-sevenDay");
    expect(seven.textContent).toContain("7-day cycle");
    expect(seven.textContent).toContain("67%");
    expect(seven.textContent).toContain("71.2 cr / 107.0 cr");
    expect(seven.textContent).toContain("resets in 3d 18h");
    expect(seven.textContent).toContain("Aligned to plan start");
    expect(seven.textContent).toContain("$142.40 · 2,310 calls");

    const lanes = within(panel).getByTestId("lane-summary");
    expect(lanes.textContent).toBe("28 review2 reserved for chat");
  });

  it("breaks spend down by review stage and by model", async () => {
    openView("costs");
    const section = await screen.findByRole("region", { name: "Spend breakdown" });
    expect(section.textContent).toContain("$156.80");
    expect(section.textContent).toContain("Last 7 days · 86.2 cr · 2,351 calls");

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
    expect(within(roles).getByLabelText("Mechanical model").textContent).toContain("deepseek-v4.1-flash-eco");
    expect(mechanical?.textContent).toContain("0.27×");
    expect(roles.querySelector('[data-role="review"]')?.textContent).toContain("auto (model preset)");
  });

  it("computes gauges and countdowns from ledger windows", () => {
    const now = Date.UTC(2026, 11, 16, 12);
    const endpoint = {
      planId: "go",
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
        estimatedPlanCredits: 0.55,
      },
    });
    // Over the limit clamps to a full gauge; the aligned cycle resets at its end.
    expect(five?.ratio).toBe(1);
    expect(five?.resetsAt).toBeUndefined();
    expect(seven?.ratio).toBeCloseTo(0.01);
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

  it("separates repository and global rules and scopes new rules to the selected repository", async () => {
    openView("rules");
    const filter = await screen.findByRole("combobox", { name: "Filter rules by repository" });
    const select = async (name: string) => {
      fireEvent.click(filter);
      fireEvent.click(await screen.findByRole("option", { name }));
    };
    await select("Global rules only 5");
    expect(statusFilter("All").textContent).toContain("5");
    expect(rulesTable().textContent).toContain("Raw API keys");

    await select("freecorps/prunae 2");
    expect(statusFilter("Pending proposals").textContent).toContain("1");
    expect(ruleRows()).toHaveLength(1);
    expect(rulesTable().textContent).toContain("packages/core");
    fireEvent.click(screen.getByRole("button", { name: "New rule" }));
    const dialog = screen.getByRole("dialog", { name: "New rule" });
    expect(within(dialog).getByRole("combobox", { name: "Repository" }).textContent).toContain("freecorps/prunae");
  });

  it("approves a pending proposal into the active rules with a toast", async () => {
    openView("rules");
    await screen.findByRole("heading", { level: 1, name: "Rules" });
    expect(pendingCards()).toHaveLength(2);
    expect(statusFilter("Pending proposals").textContent).toContain("2");

    fireEvent.click(screen.getByRole("button", { name: /^Approve proposal: Never flag `ctx\.db` reads/ }));
    expect(await screen.findByText("Rule approved")).toBeTruthy();
    await waitFor(() => expect(pendingCards()).toHaveLength(1));

    const approved = ruleRows().find((row) => row.textContent?.includes("Never flag ctx.db reads"));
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

  it("renders the GitHub App summary, shortcuts and toggles automatic reviews", async () => {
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

    const card = screen.getByRole("region", { name: "Automatic reviews" });
    const drafts = () => within(card).getByRole("switch", { name: "Review draft pull requests" });
    expect(drafts().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(drafts());
    await waitFor(() => expect(drafts().getAttribute("aria-checked")).toBe("true"));
    expect(
      within(card).getByRole("switch", { name: "Auto-review new repositories" }).getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("creates a local review token, shows it once and revokes it", async () => {
    openView("settings");
    const card = await screen.findByRole("region", { name: "Local review tokens" });
    fireEvent.change(within(card).getByRole("textbox", { name: "Token name" }), { target: { value: "laptop" } });
    fireEvent.click(within(card).getByRole("button", { name: "Create token" }));
    const shown = await within(card).findByRole("status");
    const token = /prl_[A-Za-z0-9_-]{43}/.exec(shown.textContent ?? "")?.[0];
    expect(token).toBeTruthy();
    fireEvent.click(within(shown).getByRole("button", { name: "Done" }));
    expect(card.textContent).not.toContain(token);
    expect(card.textContent).toContain(`…${token!.slice(-4)}`);
    fireEvent.click(within(card).getByRole("button", { name: "Revoke laptop" }));
    expect(await within(card).findByText("You have no tokens.")).toBeTruthy();
  });

  it("shows no token the API refused", async () => {
    const onCreate = vi.fn(() => Promise.reject(new Error("Revoke a token first")));
    render(<TokenManager tokens={[]} error={null} onCreate={onCreate} onRevoke={async () => undefined} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Token name" }), { target: { value: "laptop" } });
    const button = screen.getByRole("button", { name: "Create token" }) as HTMLButtonElement;
    fireEvent.click(button);
    await waitFor(() => expect(onCreate).toHaveBeenCalledOnce());
    await waitFor(() => expect(button.disabled).toBe(false));
    // Only the hash was sent, and nothing to copy is shown.
    expect(JSON.stringify(onCreate.mock.calls)).not.toContain("prl_");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("turns the weekly digest on with a code, and off", async () => {
    openView("settings");
    const card = await screen.findByRole("region", { name: "Weekly digest" }, { timeout: 5_000 });
    fireEvent.change(within(card).getByLabelText("Email for the digest"), { target: { value: "ana@acme.test" } });
    fireEvent.click(within(card).getByRole("button", { name: "Send code" }));
    const code = (await within(card).findByLabelText("Confirmation code")) as HTMLInputElement;
    fireEvent.change(code, { target: { value: "12 34-567" } });
    expect(code.value).toBe("123456");
    await waitFor(() =>
      expect((within(card).getByRole("button", { name: "Confirm" }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(within(card).getByRole("button", { name: "Confirm" }));
    const turnOff = await within(card).findByRole("button", { name: "Turn off" });
    expect(within(card).getByText("ana@acme.test")).toBeTruthy();
    fireEvent.click(turnOff);
    await within(card).findByLabelText("Email for the digest");
  });

  it("explains a refused digest code, and a server without email", async () => {
    const state: DigestEmailState = { available: true, address: null, pending: "ana@acme.test" };
    const onConfirm = vi.fn(async () => "wrong" as const);
    const props = { error: null, onRequest: async () => undefined, onConfirm, onTurnOff: async () => undefined };
    const view = render(<DigestEmailForm state={state} {...props} />);
    fireEvent.change(screen.getByLabelText("Confirmation code"), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect((await screen.findByRole("alert")).textContent).toContain("wrong");
    expect(onConfirm).toHaveBeenCalledWith("000000");
    // The last try ends the code: the address form comes back, and still says why.
    view.rerender(<DigestEmailForm state={{ ...state, pending: null }} {...props} />);
    expect(screen.getByRole("alert")).toBeTruthy();
    view.rerender(<DigestEmailForm state={{ available: false, address: null, pending: null }} {...props} />);
    expect(screen.getByText(/isn't set up to send emails/)).toBeTruthy();
  });

  it("adds, narrows and removes repositories of the package index", async () => {
    const row: CodeIndexRow = {
      repoId: "r1",
      fullName: "acme/lib",
      exports: true,
      imports: true,
      status: "ready",
      sha: "abcdef1234",
      indexedAt: Date.now(),
      counts: { files: 9, packages: 1, names: 12, uses: 30, skipped: 2 },
    };
    const onRoles = vi.fn(async () => undefined);
    const onRefresh = vi.fn(async () => undefined);
    const props = { repositories: [{ id: "r1", fullName: "acme/lib" }], error: null, onRoles, onRefresh };
    const view = render(<CodeIndexManager rows={[row]} {...props} />);
    expect(
      screen.getByText(/1 package, 12 exported names · 30 package uses · 2 files skipped · at abcdef1/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Uses packages: acme/lib" }));
    await waitFor(() => expect(onRoles).toHaveBeenLastCalledWith({ repoId: "r1", exports: true, imports: false }));
    const again = screen.getByRole("button", { name: "Read acme/lib again" }) as HTMLButtonElement;
    await waitFor(() => expect(again.disabled).toBe(false));
    fireEvent.click(again);
    await waitFor(() => expect(onRefresh).toHaveBeenCalledWith("r1"));
    await waitFor(() => expect(again.disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Remove acme/lib" }));
    await waitFor(() => expect(onRoles).toHaveBeenLastCalledWith({ repoId: "r1", exports: false, imports: false }));

    // The last role stays on, and a failure says what is still in use.
    view.rerender(
      <CodeIndexManager rows={[{ ...row, imports: false, status: "failed", error: "too_large" }]} {...props} />,
    );
    expect((screen.getByRole("switch", { name: "Publishes packages: acme/lib" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText(/too large to index\. Still using the index at abcdef1/)).toBeTruthy();
  });

  it("edits the org review defaults from the settings descriptor, with inherited values and sources", async () => {
    openView("settings");
    const card = await screen.findByRole("region", { name: "Review defaults" });
    // Inherited from the balanced preset, with its source.
    expect(within(card).getByLabelText("Max inline comments: 15 (inherited)")).toBeTruthy();
    expect(within(card).getAllByText("balanced preset").length).toBeGreaterThan(0);
    // Set by the preview org (models live in the model roles).
    expect(within(card).queryByRole("button", { name: "Override Review model" })).toBeNull();
    expect(within(card).getByRole("button", { name: "Reset Review model to inherited" })).toBeTruthy();
    // Cost keys are dashboard-only under the default guard.
    expect(within(card).getAllByText("Dashboard only")).toHaveLength(COST_SETTING_KEYS.length + 5);

    const save = within(card).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(within(card).getByRole("button", { name: "Override Level" }));
    fireEvent.click(within(card).getByRole("combobox", { name: "Level" }));
    fireEvent.click(await screen.findByRole("option", { name: "quiet" }));
    // The other knobs now inherit the quiet preset.
    await waitFor(() => expect(within(card).getByLabelText("Max inline comments: 5 (inherited)")).toBeTruthy());

    fireEvent.click(within(card).getByRole("button", { name: "Override Max inline comments" }));
    fireEvent.change(within(card).getByRole("spinbutton", { name: "Max inline comments" }), {
      target: { value: "99" },
    });
    expect(await within(card).findByRole("alert")).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(within(card).getByRole("spinbutton", { name: "Max inline comments" }), { target: { value: "7" } });
    await waitFor(() => expect(save.disabled).toBe(false));

    fireEvent.click(
      within(within(card).getByRole("group", { name: ".prunae.yaml may change" })).getByRole("button", {
        name: "Everything",
      }),
    );
    await waitFor(() => expect(within(card).queryAllByText("Dashboard only")).toHaveLength(5));
    fireEvent.click(save);
    expect(await screen.findByText("Review defaults saved")).toBeTruthy();
    // The saved layer is the new baseline.
    const after = screen.getByRole("region", { name: "Review defaults" });
    await waitFor(() =>
      expect((within(after).getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true),
    );
    expect((within(after).getByRole("spinbutton", { name: "Max inline comments" }) as HTMLInputElement).value).toBe(
      "7",
    );
  });

  it("finds settings by name and keeps an unsaved draft while searching", async () => {
    openView("settings");
    const search = await screen.findByRole("searchbox", { name: "Search settings" });
    const type = (value: string) => fireEvent.change(search, { target: { value } });
    // The toaster is a region too.
    const cards = () =>
      screen
        .queryAllByRole("region")
        .map((card) => card.getAttribute("aria-label"))
        .filter((name) => !name?.startsWith("Notifications"));
    const all = cards();
    expect(all).toContain("Appearance");

    const review = screen.getByRole("region", { name: "Review defaults" });
    fireEvent.click(within(review).getByRole("button", { name: "Override Max inline comments" }));
    fireEvent.change(within(review).getByRole("spinbutton", { name: "Max inline comments" }), {
      target: { value: "7" },
    });

    type("dark theme");
    expect(cards()).toEqual(["Appearance"]);
    type("draft pull");
    expect(cards()).toEqual(["Automatic reviews"]);

    // A review setting narrows its card to the matching rows, also by its `.prunae.yaml` key.
    type("comments.max_inline");
    expect(cards()).toEqual(["Review defaults"]);
    const field = within(review).getByRole("spinbutton", { name: "Max inline comments" }) as HTMLInputElement;
    expect(field.value).toBe("7");
    expect(within(review).queryByRole("button", { name: "Override Time budget" })).toBeNull();

    type("nothing like this");
    expect(cards()).toEqual([]);
    expect(screen.getByText("No settings match this search.")).toBeTruthy();

    search.focus();
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => expect(cards()).toEqual(all));
    expect(within(review).getByRole("button", { name: "Override Time budget" })).toBeTruthy();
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
