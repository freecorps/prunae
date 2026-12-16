import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { fakeAuthServer, LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

describe("opt-in landing page", () => {
  useCleanPage();

  it("goes straight to sign-in by default (self-hosted mode)", async () => {
    const server = fakeAuthServer({ "/get-session": () => ({ body: null }) });
    renderApp({ fetch: server.fetch, allowPreview: false });

    expect(await screen.findByRole("heading", { name: "Sign in to Prunae" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Evidence-based code review/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Back to prunae\.dev/i })).toBeNull();
  });

  it("shows the landing page when enabled, and navigates cleanly to sign-in and back", async () => {
    const server = fakeAuthServer({ "/get-session": () => ({ body: null }) });
    renderApp({ fetch: server.fetch, allowPreview: false }, { enableLanding: true });

    expect(await screen.findByRole("heading", { name: /Evidence-based code review/i })).toBeTruthy();
    expect(screen.getByText(/VITE_ENABLE_LANDING/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Sign in to dashboard" }));
    expect(await screen.findByRole("heading", { name: "Sign in to Prunae" })).toBeTruthy();
    expect(window.location.hash).toBe("#/signin");

    fireEvent.click(screen.getByRole("button", { name: /Back to prunae\.dev/i }));
    expect(await screen.findByRole("heading", { name: /Evidence-based code review/i })).toBeTruthy();
    expect(window.location.hash).toBe("");
  });

  it("opens sign-in directly when landing is enabled and the URL hash is #/signin", async () => {
    window.history.replaceState(null, "", "/#/signin");
    const server = fakeAuthServer({ "/get-session": () => ({ body: null }) });
    renderApp({ fetch: server.fetch, allowPreview: false }, { enableLanding: true });

    expect(await screen.findByRole("heading", { name: "Sign in to Prunae" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Back to prunae\.dev/i })).toBeTruthy();
  });

  it("bypasses the landing page for signed-in users and returns to landing on sign-out", async () => {
    window.history.replaceState(null, "", "/#/signin");
    const server = fakeAuthServer({ "/sign-out": () => ({ body: { success: true } }) });
    renderApp({ initialSession: LIVE_SESSION, fetch: server.fetch, allowPreview: false }, { enableLanding: true });

    expect(await screen.findByRole("navigation", { name: "Main" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /Evidence-based code review/i })).toBeNull();

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(await screen.findByRole("option", { name: /Sign out/ }));
    expect(await screen.findByRole("heading", { name: /Evidence-based code review/i })).toBeTruthy();
  });

  it("handles clipboard write rejection without crashing", async () => {
    const server = fakeAuthServer({ "/get-session": () => ({ body: null }) });
    let rejected = false;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () =>
          Promise.reject(new Error("Permission denied")).catch((err) => {
            rejected = true;
            throw err;
          }),
      },
    });
    renderApp({ fetch: server.fetch, allowPreview: false }, { enableLanding: true });

    const copyButton = await screen.findByRole("button", { name: "Copy clone command" });
    fireEvent.click(copyButton);
    await waitFor(() => expect(rejected).toBe(true));
    expect(screen.getByRole("heading", { name: /Evidence-based code review/i })).toBeTruthy();
  });
});
