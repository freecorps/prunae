import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

describe("⌘K command palette", () => {
  useCleanPage();

  it("opens with ⌘K and jumps to a view", async () => {
    renderApp({ initialSession: LIVE_SESSION });
    await screen.findByRole("navigation", { name: "Main" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByPlaceholderText("Type a command or search…")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("option", { name: /Costs & Models/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(window.location.hash).toBe("#/costs");
    // The first visit loads the Costs & Models chunk on demand.
    expect(await screen.findByRole("heading", { level: 1, name: "Costs & Models" }, { timeout: 5_000 })).toBeTruthy();
  });

  it("opens with Ctrl+K and from the sidebar search button, and filters commands", async () => {
    renderApp({ initialSession: LIVE_SESSION });
    await screen.findByRole("navigation", { name: "Main" });

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByPlaceholderText("Type a command or search…"), { target: { value: "rules" } });
    await waitFor(() => expect(within(dialog).queryByRole("option", { name: /Settings/ })).toBeNull());
    fireEvent.click(within(dialog).getByRole("option", { name: /Rules/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Rules" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Search and run commands" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("switches organization and opens the GitHub App install", async () => {
    renderApp({ initialSession: LIVE_SESSION });
    await screen.findByRole("navigation", { name: "Main" });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("option", { name: /Acme Robotics/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Organization: Acme Robotics/ })).toBeTruthy());

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("option", { name: /Install @prunae GitHub App/ }),
    );
    expect(window.open).toHaveBeenCalledWith(
      "https://github.com/apps/prunae/installations/new",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("supports Linear-style G-then-key navigation", async () => {
    renderApp({ initialSession: LIVE_SESSION });
    await screen.findByRole("navigation", { name: "Main" });

    fireEvent.keyDown(window, { key: "g" });
    fireEvent.keyDown(window, { key: "s" });
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
  });
});
