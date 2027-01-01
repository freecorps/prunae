import { cleanup, render } from "@testing-library/react";
import { MotionGlobalConfig } from "motion/react";
import { afterEach, beforeEach, vi } from "vite-plus/test";
import { App, type AppProps } from "../src/App.tsx";
import type { PrunaeEmberProviderProps } from "../src/lib/ember.tsx";
import { PREVIEW_ORGS, PREVIEW_USER, type PrunaeSession } from "../src/lib/session.ts";

export const BASE_URL = "http://prunae.test";

export const LIVE_SESSION: PrunaeSession = {
  mode: "live",
  user: { ...PREVIEW_USER, id: "u_1", name: "Ada Lovelace", email: "ada@freecorps.dev" },
  orgs: PREVIEW_ORGS,
  activeOrgId: "org_freecorps",
};

/** Every test starts from a clean page: no stored theme/org/preview, no hash, animations resolved instantly. */
export function useCleanPage(): void {
  beforeEach(() => {
    MotionGlobalConfig.skipAnimations = true;
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
    vi.spyOn(window, "open").mockImplementation(() => null);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });
}

/** Renders the full app against a fake API (every call 404s unless the test passes its own `fetch`). */
export function renderApp(
  auth: Omit<PrunaeEmberProviderProps, "children"> = {},
  appProps: Omit<AppProps, "auth"> = {},
) {
  return render(
    <App {...appProps} auth={{ baseUrl: BASE_URL, client: null, fetch: fakeAuthServer({}).fetch, ...auth }} />,
  );
}

export type AuthRoute = (init: RequestInit | undefined) => {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
};

/** A fake same-origin Better Auth server: `routes` maps `/api/auth/<path>` to JSON answers; unknown paths 404. */
export function fakeAuthServer(routes: Record<string, AuthRoute>) {
  const calls: { path: string; body: unknown }[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname.replace(/^\/api\/auth/, "");
    calls.push({ path, body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined });
    const route = routes[path];
    if (!route) return new Response(JSON.stringify({ message: "Not found" }), { status: 404 });
    const { status = 200, body, headers } = route(init);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  });
  return { fetch: fetchImpl as unknown as typeof fetch, calls };
}
