import { EmberClient } from "@freecorps/ember-client";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { BASE_URL, fakeAuthServer, LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

const SWITCH = { "/organization/set-active": () => ({ body: {} }) };
const GITHUB_ACCOUNT = {
  ...SWITCH,
  "/list-accounts": () => ({ body: [{ id: "acc_1", providerId: "github" }] }),
  "/get-access-token": () => ({ body: { accessToken: "ghu_user" } }),
};

const ORG = LIVE_SESSION.activeOrgId;

/** Opens the dashboard where GitHub's setup redirect lands. */
function openAfterInstall(routes: Parameters<typeof fakeAuthServer>[0], answer: () => Promise<unknown>) {
  window.history.replaceState(null, "", "/?installation_id=42&setup_action=install");
  const client = new EmberClient({ url: BASE_URL, defaultShard: "global:main" });
  vi.spyOn(client, "setAuth").mockImplementation(() => undefined);
  const action = vi.spyOn(client, "action").mockImplementation(answer as never);
  renderApp({ client, fetch: fakeAuthServer(routes).fetch, initialSession: LIVE_SESSION });
  return action;
}

describe("GitHub setup redirect", () => {
  useCleanPage();

  it("links the installation with the user's GitHub token", async () => {
    const action = openAfterInstall(GITHUB_ACCOUNT, async () => ({
      orgShardKey: "o",
      accountLogin: "acme",
      repositoriesSynced: 1,
    }));
    expect(await screen.findByText("Connected @acme")).toBeTruthy();
    expect(action.mock.calls.map((call) => call[1])).toEqual([
      { githubInstallationId: 42, githubAccessToken: "ghu_user", organizationId: ORG },
    ]);
    expect(window.location.search).toBe("");
  });

  it("shows the server's reason when an account has no GitHub sign-in", async () => {
    const action = openAfterInstall({ ...SWITCH, "/list-accounts": () => ({ body: [] }) }, async () => {
      throw new Error("Linking needs a GitHub sign-in.");
    });
    expect(await screen.findByText("Linking needs a GitHub sign-in.")).toBeTruthy();
    await waitFor(() =>
      expect(action.mock.calls.map((call) => call[1])).toEqual([{ githubInstallationId: 42, organizationId: ORG }]),
    );
  });
});

describe("Sync from GitHub", () => {
  useCleanPage();

  it("says why no installation could be linked", async () => {
    window.history.replaceState(null, "", "/#/repositories");
    const client = new EmberClient({ url: BASE_URL, defaultShard: "global:main" });
    vi.spyOn(client, "setAuth").mockImplementation(() => undefined);
    vi.spyOn(client, "action").mockImplementation((async (_ref: unknown, args: Record<string, unknown>) => {
      if (args.githubInstallationId === 42) throw new Error("Only an owner of @freecorps on GitHub can link it");
      if (args.githubAccessToken) {
        return { orgs: [{ login: "freecorps", name: "freecorps", accountType: "Organization", installationId: 42 }] };
      }
      return { installations: 0, repositoriesSynced: 0 };
    }) as never);
    const org = { id: "org_freecorps", name: "freecorps", slug: "freecorps" };
    const server = fakeAuthServer({ ...GITHUB_ACCOUNT, "/organization/list": () => ({ body: [org] }) });
    renderApp({ client, fetch: server.fetch, initialSession: LIVE_SESSION });
    fireEvent.click(await screen.findByRole("button", { name: "Sync from GitHub" }));
    expect(await screen.findByText("Only an owner of @freecorps on GitHub can link it")).toBeTruthy();
  });
});
