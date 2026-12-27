import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { OnboardingWizard, type OnboardingResult } from "../src/components/onboarding/onboarding-wizard.tsx";
import { useCleanPage } from "./helpers.tsx";

function status() {
  return screen.getByLabelText(/GitHub App status/).textContent;
}

describe("onboarding wizard", () => {
  useCleanPage();

  it("walks through install → LLM endpoint (OpenDesign Cloud preset) → auto-review", async () => {
    const onComplete = vi
      .fn<(result: OnboardingResult) => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const verifyInstallation = vi.fn(async () => true);
    const testConnection = vi.fn(async () => ({ ok: true, latencyMs: 120 }));
    render(
      <OnboardingWizard
        mode="preview"
        verifyInstallation={verifyInstallation}
        testConnection={testConnection}
        onComplete={onComplete}
      />,
    );

    // Step 1 — GitHub App.
    expect(screen.getByRole("heading", { name: "Install the @prunae GitHub App" })).toBeTruthy();
    expect(screen.getByText("0/3 complete")).toBeTruthy();
    expect(status()).toContain("Not installed");
    const continueButton = () => screen.getByRole("button", { name: /Continue/ });
    expect((continueButton() as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Install on GitHub/ }));
    expect(window.open).toHaveBeenCalledWith(
      "https://github.com/apps/prunae/installations/new",
      "_blank",
      "noopener,noreferrer",
    );
    expect(status()).toContain("Waiting for GitHub");

    fireEvent.click(screen.getByRole("button", { name: /Verify installation/ }));
    await waitFor(() => expect(status()).toContain("Installed"));
    expect(verifyInstallation).toHaveBeenCalledOnce();
    expect((continueButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(continueButton());

    // Step 2 — LLM endpoint, OpenDesign Cloud preselected.
    expect(await screen.findByRole("heading", { name: "Connect an LLM endpoint" })).toBeTruthy();
    expect(screen.getByText("1/3 complete")).toBeTruthy();
    expect((screen.getByRole("radio", { name: "OpenDesign Cloud" }) as HTMLInputElement).checked).toBe(true);
    for (const [plan, slots] of [
      ["Go", 10],
      ["Plus", 20],
      ["Pro", 30],
      ["Max", 50],
    ] as const) {
      expect(screen.getByRole("radio", { name: `${plan} plan, ${slots} concurrent calls` })).toBeTruthy();
    }
    expect(screen.getByText("0.27×", { selector: "p span" })).toBeTruthy();
    expect((screen.getByRole("radio", { name: /deepseek-v4\.1-flash-eco/ }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole("radio", { name: "RouterPlus" }));
    expect(screen.getByTestId("plan-summary").textContent).toContain("4 review slots");
    fireEvent.click(screen.getByRole("radio", { name: "Pass Plus plan, 10 concurrent calls" }));
    expect(screen.getByTestId("plan-summary").textContent).toContain("8 review slots");
    fireEvent.click(screen.getByRole("radio", { name: "OpenDesign Cloud" }));
    fireEvent.click(screen.getByRole("radio", { name: "Pro plan, 30 concurrent calls" }));
    expect(screen.getByTestId("plan-summary").textContent).toContain("Up to 30 parallel review calls on Pro");

    // Another provider swaps the preset form; coming back restores the OpenDesign preset.
    fireEvent.click(screen.getByRole("radio", { name: "Anthropic" }));
    expect(screen.queryByTestId("plan-summary")).toBeNull();
    expect((screen.getByLabelText("Base URL") as HTMLInputElement).value).toBe("https://api.anthropic.com/v1");
    fireEvent.click(screen.getByRole("radio", { name: "OpenDesign Cloud" }));
    expect(screen.getByTestId("plan-summary").textContent).toContain("Pro");

    expect((continueButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "od-test-key" } });
    fireEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    expect(await screen.findByText("Connected")).toBeTruthy();
    expect(testConnection).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "opendesign", plan: "pro", apiKey: "od-test-key" }),
    );
    fireEvent.click(continueButton());

    // Step 3 — auto-review toggles.
    expect(await screen.findByRole("heading", { name: "Enable auto-review" })).toBeTruthy();
    expect(screen.getByText("2/3 complete")).toBeTruthy();
    const opendesignSdk = screen.getByRole("switch", { name: "Auto-review freecorps/opendesign-sdk" });
    expect(opendesignSdk.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(opendesignSdk);
    expect(opendesignSdk.getAttribute("aria-checked")).toBe("true");

    const save = screen.getByRole("button", { name: "Enable auto-review on 3 repositories" }) as HTMLButtonElement;
    fireEvent.click(save);
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(opendesignSdk.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(save);
    expect(await screen.findByRole("heading", { name: "You're all set" })).toBeTruthy();
    expect(screen.getByText("3/3 complete")).toBeTruthy();

    expect(onComplete).toHaveBeenCalledTimes(2);
    expect(onComplete.mock.calls[1]).toEqual(onComplete.mock.calls[0]);
    const result = onComplete.mock.calls[0]?.[0];
    expect(result?.endpoint).toEqual({
      provider: "opendesign",
      plan: "pro",
      model: "deepseek-v4.1-flash-eco",
      baseUrl: "https://amr-link.open-design.ai/v1",
    });
    expect(result?.endpoint).not.toHaveProperty("apiKey");
    expect(result?.repositories).toEqual(["freecorps/prunae", "freecorps/ember", "freecorps/opendesign-sdk"]);
  });

  it.each([true, false])("passes the RouterPlus review routing choice through live setup (%s)", async (active) => {
    const onComplete = vi.fn();
    render(<OnboardingWizard mode="live" alreadyInstalled repositories={[]} onComplete={onComplete} />);
    fireEvent.click(screen.getByRole("radio", { name: "RouterPlus" }));
    const toggle = screen.getByRole("switch", { name: /organization reviews/ });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    if (!active) fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
    await waitFor(() =>
      expect(onComplete).toHaveBeenCalledWith({
        endpoint: expect.objectContaining({
          provider: "routerplus",
          plan: "pass",
          secretRef: "ROUTERPLUS_API_KEY",
          useForReviews: active,
        }),
        repositories: [],
      }),
    );
  });

  it("reopens a passed step with Edit and keeps its state", async () => {
    const onSkip = vi.fn();
    render(<OnboardingWizard mode="preview" verifyInstallation={async () => true} onSkip={onSkip} />);

    fireEvent.click(screen.getByRole("button", { name: /Skip for now/ }));
    expect(await screen.findByRole("heading", { name: "Connect an LLM endpoint" })).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Max plan, 50 concurrent calls" }));

    // The skipped step collapses to a summary line; Resume reopens it inline.
    expect(screen.queryByRole("heading", { name: "Install the @prunae GitHub App" })).toBeNull();
    expect(screen.getByText("Skipped · install it later")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Resume Install GitHub App" }));
    expect(await screen.findByRole("heading", { name: "Install the @prunae GitHub App" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Skip for now/ }));
    await screen.findByRole("heading", { name: "Connect an LLM endpoint" });
    expect((screen.getByRole("radio", { name: "Max plan, 50 concurrent calls" }) as HTMLInputElement).checked).toBe(
      true,
    );

    fireEvent.click(screen.getByRole("button", { name: "Skip setup" }));
    expect(onSkip).toHaveBeenCalledOnce();
  });

  it("explains when the installation is not detected yet", async () => {
    render(<OnboardingWizard mode="live" verifyInstallation={async () => false} repositories={[]} />);

    fireEvent.click(screen.getByRole("button", { name: /Install on GitHub/ }));
    fireEvent.click(screen.getByRole("button", { name: /Verify installation/ }));
    expect(await screen.findByText(/Not detected yet/)).toBeTruthy();
    expect(status()).toContain("Waiting for GitHub");
  });
});
