import { EmberClient } from "@freecorps/ember-client";
import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { PrunaeEmberProvider } from "../src/lib/ember.tsx";
import { useSession, type SessionContextValue } from "../src/lib/session.ts";
import { BASE_URL, fakeAuthServer, LIVE_SESSION, useCleanPage } from "./helpers.tsx";

/** The provider alone, with a spied client: `session()` is the latest context value. */
function renderProvider(routes: Parameters<typeof fakeAuthServer>[0] = {}) {
  const client = new EmberClient({ url: BASE_URL, defaultShard: "global:main" });
  const action = vi.spyOn(client, "action");
  const setAuth = vi.spyOn(client, "setAuth").mockImplementation(() => undefined);
  const clearAuth = vi.spyOn(client, "clearAuth").mockImplementation(() => undefined);
  const server = fakeAuthServer({ "/organization/set-active": () => ({ body: {} }), ...routes });
  let latest: SessionContextValue | undefined;
  function Probe() {
    latest = useSession();
    return null;
  }
  render(
    <PrunaeEmberProvider baseUrl={BASE_URL} client={client} fetch={server.fetch} initialSession={LIVE_SESSION}>
      <Probe />
    </PrunaeEmberProvider>,
  );
  return { setAuth, clearAuth, action, server, session: () => latest! };
}

describe("Ember identity of the dashboard", () => {
  useCleanPage();

  it("switches organization as the same person, once the server has the new one", async () => {
    const { setAuth, server, session } = renderProvider();
    expect(setAuth).toHaveBeenCalledTimes(1);

    act(() => session().setActiveOrg("org_acme"));
    // A token asked for now would still name the old organization.
    expect(setAuth).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(setAuth).toHaveBeenCalledTimes(2));
    expect(server.calls.at(-1)).toEqual({ path: "/organization/set-active", body: { organizationId: "org_acme" } });
    expect(setAuth.mock.lastCall![1]).toEqual({ samePerson: true });
    expect(session().activeOrg?.id).toBe("org_acme");
  });

  it("leaves the server with the organization picked last", async () => {
    const { server, session } = renderProvider();
    act(() => session().setActiveOrg("org_acme"));
    act(() => session().setActiveOrg("org_personal"));
    act(() => session().setActiveOrg("org_freecorps"));
    await waitFor(() => expect(server.calls.at(-1)?.body).toEqual({ organizationId: "org_freecorps" }));
    // One at a time, so they cannot overtake each other; those picked over are not asked for.
    expect(server.calls).toHaveLength(1);
    expect(session().activeOrg?.id).toBe("org_freecorps");
  });

  it("goes back to the organization of the session when the server refuses the switch", async () => {
    const { setAuth, session } = renderProvider({ "/organization/set-active": () => ({ status: 500, body: {} }) });
    act(() => session().setActiveOrg("org_acme"));
    expect(session().activeOrg?.id).toBe("org_acme");
    await waitFor(() => expect(session().activeOrg?.id).toBe("org_freecorps"));
    expect(setAuth).toHaveBeenCalledTimes(1);
  });

  it("keeps a switch waiting while an installation syncs, and the sync leaves the user's pick", async () => {
    const orgs = [
      { id: "org_freecorps", slug: "freecorps", name: "FreeCorps" },
      { id: "org_acme", slug: "acme-robotics", name: "Acme Robotics" },
    ];
    const { action, server, session } = renderProvider({
      "/list-accounts": () => ({ body: [{ id: "acc", providerId: "github" }] }),
      "/get-access-token": () => ({ body: { accessToken: "gh" } }),
      "/organization/list": () => ({ body: orgs }),
    });
    let finish!: (result: unknown) => void;
    action
      .mockResolvedValueOnce({
        orgs: [{ login: "freecorps", name: "FreeCorps", accountType: "Organization", installationId: 7 }],
      })
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

    let result: Promise<{ syncedRepos: number }>;
    act(() => void (result = session().syncGitHubOrgs!()));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.lastCall![1]).toMatchObject({ githubInstallationId: 7, organizationId: "org_freecorps" });

    const activated = () => server.calls.filter((c) => c.path === "/organization/set-active").map((c) => c.body);
    act(() => session().setActiveOrg("org_acme"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(activated()).toEqual([{ organizationId: "org_freecorps" }]);

    await act(async () => {
      finish({ installations: 1, repositoriesSynced: 3 });
      expect((await result).syncedRepos).toBe(3);
    });
    expect(activated().at(-1)).toEqual({ organizationId: "org_acme" });
    expect(
      activated().filter((b) => (b as { organizationId: string }).organizationId === "org_freecorps"),
    ).toHaveLength(1);
    expect(session().activeOrg?.id).toBe("org_acme");
  });

  it("says so when somebody else signs in, and signs out", async () => {
    const { setAuth, clearAuth, session } = renderProvider({
      "/sign-in/email": () => ({ body: {} }),
      "/get-session": () => ({ body: { user: { id: "u_2", email: "bob@freecorps.dev" }, session: {} } }),
      "/organization/list": () => ({ body: [{ id: "org_acme", slug: "acme", name: "Acme" }] }),
    });
    expect(setAuth.mock.lastCall![1]).toEqual({ otherPerson: false });

    await act(async () => {
      await session().signIn.email({ email: "bob@freecorps.dev", password: "x" });
    });
    expect(setAuth).toHaveBeenCalledTimes(2);
    expect(setAuth.mock.lastCall![1]).toEqual({ otherPerson: true });

    expect(clearAuth).not.toHaveBeenCalled();
    await act(async () => session().signOut());
    expect(clearAuth).toHaveBeenCalledTimes(1);
  });
});
