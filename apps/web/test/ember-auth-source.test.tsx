import { EmberClient } from "@freecorps/ember-client";
import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { PrunaeEmberProvider } from "../src/lib/ember.tsx";
import { useSession, type SessionContextValue } from "../src/lib/session.ts";
import { BASE_URL, fakeAuthServer, LIVE_SESSION, useCleanPage } from "./helpers.tsx";

/** The provider alone, with a spied client: `session()` is the latest context value. */
function renderProvider(routes: Parameters<typeof fakeAuthServer>[0] = {}) {
  const client = new EmberClient({ url: BASE_URL, defaultShard: "global:main" });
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
  return { setAuth, clearAuth, server, session: () => latest! };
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
