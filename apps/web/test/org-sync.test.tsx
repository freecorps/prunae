import { EmberClient } from "@freecorps/ember-client";
import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { PrunaeEmberProvider } from "../src/lib/ember.tsx";
import { useSession } from "../src/lib/session.ts";
import { BASE_URL, fakeAuthServer, useCleanPage } from "./helpers.tsx";

const org = (id: string, name: string) => ({ id, name, slug: name.toLowerCase() });
const installation = (login: string, installationId: number) => ({
  login,
  name: login,
  accountType: "Organization",
  installationId,
});

/** Loads the page of a signed-in person and lets the background GitHub sync finish. */
async function load({
  stored,
  active,
  orgs = [org("org_free", "freecorps"), org("org_acme", "acme"), org("org_team", "Team")],
  installations = [installation("acme", 1), installation("freecorps", 2)],
  listFailsAfterSync = false,
  token = "gho_x" as string | null,
}: {
  stored?: string;
  active: string;
  orgs?: ReturnType<typeof org>[];
  installations?: ReturnType<typeof installation>[];
  listFailsAfterSync?: boolean;
  token?: string | null;
}) {
  if (stored) localStorage.setItem("prunae-active-org", stored);
  const result = { serverOrg: active, synced: 0 };
  const server = fakeAuthServer({
    "/get-session": () => ({
      body: {
        user: { id: "u1", email: "ada@freecorps.dev", name: "Ada" },
        session: { activeOrganizationId: result.serverOrg },
      },
    }),
    "/organization/list": () => {
      if (listFailsAfterSync && result.synced > 0) throw new Error("connection lost");
      return { body: orgs };
    },
    "/organization/set-active": (init) => {
      result.serverOrg = (JSON.parse(init?.body as string) as { organizationId: string }).organizationId;
      return { body: {} };
    },
    "/organization/update": (init) => {
      const { organizationId, data } = JSON.parse(init?.body as string) as {
        organizationId: string;
        data: { name: string; slug: string };
      };
      orgs = orgs.map((o) => (o.id === organizationId ? { ...o, ...data } : o));
      return { body: orgs.find((o) => o.id === organizationId) };
    },
    "/list-accounts": () => ({ body: token ? [{ id: "acc1", providerId: "github", accountId: "99" }] : [] }),
    "/get-access-token": () => (token ? { body: { accessToken: token } } : { status: 400, body: {} }),
    "/token": () => ({ body: { token: "jwt" } }),
  });
  const client = new EmberClient({ url: BASE_URL, defaultShard: "global:main" });
  vi.spyOn(client, "setAuth").mockImplementation(() => undefined);
  vi.spyOn(client, "action").mockImplementation((async (_ref: unknown, args: object) => {
    if (!("githubInstallationId" in args)) return { orgs: installations };
    result.synced++;
    return { installations: 1, repositoriesSynced: 3 };
  }) as never);
  const Shown = () => <output>{useSession().activeOrg?.id}</output>;
  render(
    <PrunaeEmberProvider baseUrl={BASE_URL} client={client} fetch={server.fetch}>
      <Shown />
    </PrunaeEmberProvider>,
  );
  await waitFor(() => expect(result.synced).toBe(token ? installations.length : 0));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  return { ...result, shown: screen.getByRole("status").textContent };
}

describe("GitHub organization sync", () => {
  useCleanPage();

  it.each(["org_team", "org_free"])("keeps the chosen organization on reload (%s)", async (stored) => {
    expect(await load({ stored, active: stored })).toMatchObject({ shown: stored, serverOrg: stored });
    expect(localStorage.getItem("prunae-active-org")).toBe(stored);
  });

  it("opens the first installed organization when none was chosen, or the choice is gone", async () => {
    expect(await load({ stored: "org_left", active: "org_team" })).toMatchObject({
      shown: "org_acme",
      serverOrg: "org_acme",
    });
  });

  it("moves to the placeholder that just became the installed organization", async () => {
    const result = await load({
      stored: "org_team",
      active: "org_team",
      orgs: [org("org_team", "Team"), { id: "org_ada", name: "Ada", slug: "ada-u1" }],
      installations: [installation("team", 1), installation("acme", 2)],
    });
    expect(result).toMatchObject({ shown: "org_ada", serverOrg: "org_ada" });
  });

  it("leaves the server on the organization on screen when the sync fails halfway", async () => {
    expect(await load({ stored: "org_team", active: "org_team", listFailsAfterSync: true })).toMatchObject({
      shown: "org_team",
      serverOrg: "org_team",
    });
  });

  it("tells the server which organization is on screen when there is no GitHub token", async () => {
    expect(await load({ stored: "org_team", active: "org_acme", token: null })).toMatchObject({
      shown: "org_team",
      serverOrg: "org_team",
    });
  });
});
