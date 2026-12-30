import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";
import { fakeAuthServer, LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

describe("auth gate", () => {
  useCleanPage();

  it("shows the sign-in form when the API reports no session", async () => {
    const server = fakeAuthServer({ "/get-session": () => ({ body: null }) });
    renderApp({ fetch: server.fetch, allowPreview: false });

    expect(await screen.findByRole("heading", { name: "Sign in to Prunae" })).toBeTruthy();
    expect(screen.getByLabelText("Email")).toBeTruthy();
    expect(screen.getByLabelText("Password")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Continue with GitHub/ })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
    // Preview bypass stays hidden when a backend answered and preview is not allowed.
    expect(screen.queryByRole("button", { name: /preview workspace/i })).toBeNull();
  });

  it("validates inline before calling the API", async () => {
    const server = fakeAuthServer({ "/get-session": () => ({ body: null }) });
    renderApp({ fetch: server.fetch, allowPreview: false });

    fireEvent.click(await screen.findByRole("button", { name: "Sign in" }));
    expect(screen.getByText("Enter your email.")).toBeTruthy();
    expect(screen.getByText("Enter your password.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "not-an-email" } });
    expect(screen.getByText("That doesn't look like an email address.")).toBeTruthy();
    expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true");
    expect(server.calls.some((c) => c.path === "/sign-in/email")).toBe(false);
  });

  it("signs in with email and password through Better Auth, then renders the shell", async () => {
    let signedIn = false;
    const server = fakeAuthServer({
      "/get-session": () => ({
        body: signedIn ? { session: { activeOrganizationId: null }, user: LIVE_SESSION.user } : null,
      }),
      "/sign-in/email": () => {
        signedIn = true;
        return { body: { redirect: false, token: "t" } };
      },
      "/organization/list": () => ({ body: [{ id: "org_freecorps", name: "FreeCorps", slug: "freecorps" }] }),
    });
    renderApp({ fetch: server.fetch, allowPreview: false });

    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@freecorps.dev" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(await screen.findByRole("navigation", { name: "Main" })).toBeTruthy();
    expect(server.calls.find((c) => c.path === "/sign-in/email")?.body).toMatchObject({
      email: "ada@freecorps.dev",
      password: "correct horse",
    });
    expect(screen.getByRole("button", { name: /Organization: FreeCorps/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Account: Ada Lovelace/ })).toBeTruthy();
  });

  it("shows the server's error inline when sign-in is refused", async () => {
    const server = fakeAuthServer({
      "/get-session": () => ({ body: null }),
      "/sign-in/email": () => ({
        status: 401,
        body: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
      }),
    });
    renderApp({ fetch: server.fetch, allowPreview: false });

    fireEvent.change(await screen.findByLabelText("Email"), { target: { value: "ada@freecorps.dev" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "wrong-password" } });
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Invalid email or password");
    expect(screen.queryByRole("navigation", { name: "Main" })).toBeNull();
  });

  it("offers the preview workspace when no API is attached", async () => {
    const offline = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    renderApp({ fetch: offline });

    expect(await screen.findByText("No API attached")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Explore the preview workspace/ }));
    expect(await screen.findByRole("navigation", { name: "Main" })).toBeTruthy();
    // The top bar carries the data source; the Overview no longer repeats it.
    expect(screen.getAllByText("Preview").length).toBeGreaterThan(0);
    expect(localStorage.getItem("prunae-preview")).toBe("1");
  });

  it("renders the app shell, navigation and org switcher for a signed-in user", async () => {
    renderApp({
      fetch: fakeAuthServer({ "/organization/set-active": () => ({ body: {} }) }).fetch,
      initialSession: LIVE_SESSION,
    });

    const nav = await screen.findByRole("navigation", { name: "Main" });
    for (const label of ["Overview", "Reviews", "Repositories", "Rules", "Costs & Models", "Settings"]) {
      expect(within(nav).getByRole("button", { name: new RegExp(label) })).toBeTruthy();
    }
    expect(
      within(nav)
        .getByRole("button", { name: /Overview/ })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();

    // Sidebar navigation updates the view and the hash.
    fireEvent.click(within(nav).getByRole("button", { name: /Reviews/ }));
    expect(await screen.findByRole("main", { name: "Reviews" })).toBeTruthy();
    expect(window.location.hash).toBe("#/reviews");
    expect(
      within(nav)
        .getByRole("button", { name: /Reviews/ })
        .getAttribute("aria-current"),
    ).toBe("page");

    // Org switcher: open the menu and pick another organization.
    const trigger = screen.getByRole("button", { name: /Organization: FreeCorps/ });
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Acme Robotics/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Organization: Acme Robotics/ })).toBeTruthy());
    expect(localStorage.getItem("prunae-active-org")).toBe("org_acme");
  });

  it("signs out back to the sign-in view", async () => {
    const server = fakeAuthServer({ "/sign-out": () => ({ body: { success: true } }) });
    renderApp({ initialSession: LIVE_SESSION, fetch: server.fetch, allowPreview: false });

    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(await screen.findByRole("option", { name: /Sign out/ }));
    expect(await screen.findByRole("heading", { name: "Sign in to Prunae" })).toBeTruthy();
    expect(server.calls.some((c) => c.path === "/sign-out")).toBe(true);
  });
});

describe("theme", () => {
  useCleanPage();

  it("defaults to dark and persists a toggle", async () => {
    renderApp({ initialSession: LIVE_SESSION });
    await screen.findByRole("navigation", { name: "Main" });
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Switch to light theme" }));
    await waitFor(() => expect(document.documentElement.classList.contains("dark")).toBe(false));
    expect(localStorage.getItem("prunae-theme")).toBe("light");
  });
});
