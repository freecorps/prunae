import { EmberClient, type AuthTokenFetcher } from "@freecorps/ember-client";
import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { type AuthRoute, BASE_URL, fakeAuthServer, LIVE_SESSION, renderApp, useCleanPage } from "./helpers.tsx";

/** The token source the provider hands to the Ember client for a live session. */
async function tokenSource(answer: AuthRoute): Promise<AuthTokenFetcher> {
  const client = new EmberClient({ url: BASE_URL, defaultShard: "global:main" });
  const setAuth = vi.spyOn(client, "setAuth").mockImplementation(() => undefined);
  const server = fakeAuthServer({ "/token": answer });
  renderApp({ client, fetch: server.fetch, initialSession: LIVE_SESSION });
  await waitFor(() => expect(setAuth).toHaveBeenCalled());
  return setAuth.mock.lastCall![0]!;
}

describe("Ember token source", () => {
  useCleanPage();

  it("answers the JWT of the session", async () => {
    const source = await tokenSource(() => ({ body: { token: "jwt" } }));
    expect(await source()).toBe("jwt");
  });

  it("answers null when nobody is signed in", async () => {
    const source = await tokenSource(() => ({ status: 401, body: { code: "UNAUTHORIZED" } }));
    expect(await source()).toBeNull();
  });

  it.each(["X-Retry-After", "Retry-After"])("passes the wait from %s to Ember on a 429", async (header) => {
    const source = await tokenSource(() => ({ status: 429, headers: { [header]: "12" }, body: {} }));
    await expect(source()).rejects.toMatchObject({ code: "RateLimited", data: { retryAfterMs: 12_000 } });
  });

  it("throws when it cannot tell who is signed in", async () => {
    for (const answer of [
      { status: 503, body: {} },
      { status: 429, body: {} },
      { status: 200, body: {} },
    ]) {
      const source = await tokenSource(() => answer);
      await expect((async () => source())()).rejects.toThrow();
    }
    const offline = await tokenSource(() => {
      throw new TypeError("Failed to fetch");
    });
    await expect((async () => offline())()).rejects.toThrow();
  });
});
