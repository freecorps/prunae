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

function organizationOf(init: RequestInit | undefined): string {
  return (JSON.parse(init?.body as string) as { organizationId: string }).organizationId;
}

/** The organizations the server was asked to make active, in order. */
function activated(server: ReturnType<typeof fakeAuthServer>): string[] {
  return server.calls
    .filter((c) => c.path === "/organization/set-active")
    .map((c) => (c.body as { organizationId: string }).organizationId);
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

  it("puts the organization before back on the server too when it refuses the switch", async () => {
    // Better Auth clears the active organization when it refuses one.
    const { setAuth, server, session } = renderProvider({
      "/organization/set-active": (init) => ({ status: organizationOf(init) === "org_acme" ? 403 : 200, body: {} }),
    });
    act(() => session().setActiveOrg("org_acme"));
    expect(session().activeOrg?.id).toBe("org_acme");
    await waitFor(() => expect(session().activeOrg?.id).toBe("org_freecorps"));
    expect(activated(server)).toEqual(["org_acme", "org_freecorps"]);
    // The token of the refused attempt names no organization: a new one is asked for after each change.
    expect(setAuth).toHaveBeenCalledTimes(3);
  });

  it("drops a page's call that waited for a switch that failed", async () => {
    const { server, session } = renderProvider({
      "/organization/set-active": (init) => ({ status: organizationOf(init) === "org_acme" ? 500 : 200, body: {} }),
    });
    const work = vi.fn(async () => "done");
    act(() => session().setActiveOrg("org_acme"));
    await act(async () => {
      await expect(session().runInOrg("org_acme", work)).rejects.toThrow("changed meanwhile");
    });
    expect(work).not.toHaveBeenCalled();
    expect(activated(server)).toEqual(["org_acme", "org_freecorps"]);
    expect(session().activeOrg?.id).toBe("org_freecorps");
    await expect(session().runInOrg("org_freecorps", work)).resolves.toBe("done");
  });

  it("does not hand a page's call to the user who signed in while it ran", async () => {
    const { server, session } = renderProvider({
      "/sign-out": () => ({ body: {} }),
      "/sign-in/email": () => ({ body: {} }),
      "/get-session": () => ({ body: { user: { id: "u_2", email: "bob@freecorps.dev" }, session: {} } }),
      "/organization/list": () => ({ body: [{ id: "org_acme", slug: "acme", name: "Acme" }] }),
    });
    let finish!: (value: string) => void;
    const running = session().runInOrg("org_freecorps", () => new Promise<string>((resolve) => (finish = resolve)));
    const ended = expect(running).rejects.toThrow("The session ended meanwhile.");
    await waitFor(() => expect(finish).toBeDefined());
    await act(async () => session().signOut());
    await act(async () => {
      await session().signIn.email({ email: "bob@freecorps.dev", password: "x" });
    });
    const before = server.calls.length;
    finish("nothing synced");
    await ended;
    expect(session().user?.id).toBe("u_2");
    expect(server.calls).toHaveLength(before);
  });

  describe("a GitHub sync", () => {
    const ORGS = [
      { id: "org_freecorps", slug: "freecorps", name: "FreeCorps" },
      { id: "org_acme", slug: "acme-robotics", name: "Acme Robotics" },
    ];
    const INSTALLED = { login: "freecorps", name: "FreeCorps", accountType: "Organization", installationId: 7 };

    /** A provider whose sync has found `orgs` on GitHub and waits in the call for the first installation. */
    async function syncing(routes: Parameters<typeof fakeAuthServer>[0] = {}, orgs: unknown[] = [INSTALLED]) {
      const provider = renderProvider({
        "/list-accounts": () => ({ body: [{ id: "acc", providerId: "github" }] }),
        "/get-access-token": () => ({ body: { accessToken: "gh" } }),
        "/organization/list": () => ({ body: ORGS }),
        "/sign-out": () => ({ body: {} }),
        ...routes,
      });
      let finish!: (result: unknown) => void;
      provider.action
        .mockResolvedValueOnce({ orgs })
        .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      let result!: ReturnType<NonNullable<SessionContextValue["syncGitHubOrgs"]>>;
      act(() => void (result = provider.session().syncGitHubOrgs!()));
      await waitFor(() => expect(provider.action).toHaveBeenCalledTimes(2));
      const end = () =>
        act(async () => {
          finish({ installations: 1, repositoriesSynced: 3 });
          await result;
        });
      return { ...provider, result, end };
    }

    it("keeps a switch waiting while an installation syncs, and leaves the user's pick", async () => {
      const { action, server, session, result, end } = await syncing();
      expect(action.mock.lastCall![1]).toMatchObject({ githubInstallationId: 7, organizationId: "org_freecorps" });

      act(() => session().setActiveOrg("org_acme"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(activated(server)).toEqual(["org_freecorps"]);

      await end();
      expect(await result).toMatchObject({ ok: true, syncedRepos: 3 });
      expect(activated(server)).toEqual(["org_freecorps", "org_acme", "org_acme"]);
      expect(session().activeOrg?.id).toBe("org_acme");
    });

    it("keeps the pick when the organizations cannot be listed at the end", async () => {
      let lists = 0;
      const { server, session, end } = await syncing({
        "/organization/list": () => (++lists === 1 ? { body: ORGS } : { status: 500, body: {} }),
      });
      act(() => session().setActiveOrg("org_acme"));
      await end();
      expect(lists).toBe(2);
      expect(activated(server).at(-1)).toBe("org_acme");
      expect(session().activeOrg?.id).toBe("org_acme");
      expect(session().orgs).toHaveLength(ORGS.length);
    });

    it("shows the organization the server is on, and says so, when the pick cannot be restored", async () => {
      const { session, result, end } = await syncing({
        "/organization/set-active": (init) => ({ status: organizationOf(init) === "org_acme" ? 500 : 200, body: {} }),
      });
      act(() => session().setActiveOrg("org_acme"));
      await end();
      await waitFor(() => expect(session().activeOrg?.id).toBe("org_freecorps"));
      expect(await result).toMatchObject({ ok: true });
    });

    it("ends on an organization the user is still in when the server refuses the one it synced", async () => {
      let lists = 0;
      const { action, server, session } = renderProvider({
        "/list-accounts": () => ({ body: [{ id: "acc", providerId: "github" }] }),
        "/get-access-token": () => ({ body: { accessToken: "gh" } }),
        // Removed from Acme between the two lists.
        "/organization/list": () => ({ body: ++lists === 1 ? ORGS : ORGS.slice(0, 1) }),
        "/organization/set-active": (init) => ({ status: organizationOf(init) === "org_acme" ? 403 : 200, body: {} }),
      });
      action.mockResolvedValueOnce({ orgs: [{ ...INSTALLED, login: "acme-robotics" }] });
      await act(async () => {
        expect(await session().syncGitHubOrgs!()).toMatchObject({ ok: true, syncedRepos: 0 });
      });
      expect(action).toHaveBeenCalledTimes(1);
      expect(activated(server)).toEqual(["org_acme", "org_freecorps"]);
      expect(session().activeOrg?.id).toBe("org_freecorps");
    });

    it("says so when the pick was taken, but cannot be restored at the end", async () => {
      let acme = 0;
      const { server, session, result, end } = await syncing({
        "/organization/set-active": (init) => ({
          status: organizationOf(init) === "org_acme" && ++acme > 1 ? 500 : 200,
          body: {},
        }),
      });
      act(() => session().setActiveOrg("org_acme"));
      await end();
      expect(await result).toMatchObject({ ok: false, error: expect.stringContaining("could not switch back") });
      expect(activated(server)).toEqual(["org_freecorps", "org_acme", "org_acme", "org_freecorps"]);
      expect(session().activeOrg?.id).toBe("org_freecorps");
    });

    it("does not ask for the GitHub token of the next user", async () => {
      const provider: ReturnType<typeof renderProvider> = renderProvider({
        "/sign-out": () => ({ body: {} }),
        "/list-accounts": () => {
          void provider.session().signOut();
          return { body: [{ id: "acc", providerId: "github" }] };
        },
      });
      await act(async () => {
        expect(await provider.session().syncGitHubOrgs!()).toMatchObject({ ok: false });
      });
      expect(provider.server.calls.map((c) => c.path)).not.toContain("/get-access-token");
      expect(provider.action).not.toHaveBeenCalled();
    });

    it("creates organizations without making them active", async () => {
      const beta = { id: "org_beta", slug: "beta", name: "Beta" };
      const { server, end } = await syncing({ "/organization/create": () => ({ body: beta }) }, [
        { login: "beta", name: "Beta", accountType: "Organization" },
        INSTALLED,
      ]);
      expect(server.calls.find((c) => c.path === "/organization/create")?.body).toMatchObject({
        slug: "beta",
        keepCurrentActiveOrganization: true,
      });
      await end();
    });

    it("ends with its session: nothing more is asked with the next user's cookie", async () => {
      const second = { login: "beta", name: "Beta", accountType: "Organization", installationId: 8 };
      const { action, server, session, result, end } = await syncing({}, [INSTALLED, second]);
      await act(async () => session().signOut());
      const before = server.calls.length;
      await end();
      expect(await result).toMatchObject({ ok: false, error: "The session ended meanwhile." });
      expect(server.calls).toHaveLength(before);
      expect(action).toHaveBeenCalledTimes(2);
      expect(session().session).toBeNull();
    });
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
