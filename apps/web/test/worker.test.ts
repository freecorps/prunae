// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import worker, { forward, isForwarded, type Env, type Fetcher } from "../worker/index.ts";

const WEB = "https://prunae.test";
const API_URL = "https://api.prunae.example";

/** A stub binding that records every request it receives. */
function binding(respond: (request: Request) => Response = () => new Response("ok")) {
  const seen: Request[] = [];
  const fetcher: Fetcher = {
    fetch: async (request) => {
      seen.push(request);
      return respond(request);
    },
  };
  return { fetcher, seen };
}

function setup({ bindApi = true } = {}) {
  const assets = binding(() => new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
  const api = binding(() => Response.json({ ok: true }));
  const env: Env = { ASSETS: assets.fetcher, PRUNAE_API_URL: API_URL, ...(bindApi ? { API: api.fetcher } : {}) };
  return { assets, api, env };
}

const only = <T>(list: T[]): T => {
  expect(list).toHaveLength(1);
  return list[0] as T;
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("web worker: static assets", () => {
  it.each(["/", "/assets/app.js", "/reviews", "/apis", "/mcp/extra", "/statuses"])(
    "serves %s from ASSETS",
    async (path) => {
      const { assets, api, env } = setup();
      const request = new Request(`${WEB}${path}`);
      const res = await worker.fetch(request, env);
      expect(await res.text()).toBe("<!doctype html>");
      expect(only(assets.seen)).toBe(request);
      expect(api.seen).toHaveLength(0);
    },
  );
});

describe("web worker: forwarded paths", () => {
  it.each([
    "/api/auth/get-session",
    "/api/query?shard=org%3Aorg_1&q=reviews",
    "/ws",
    "/webhooks/github",
    "/mcp",
    "/local-reviews/acme/app",
    "/badges/freecorps/prunae.svg",
    "/traces/rev_1",
    "/health",
    "/status",
  ])("forwards %s to the API binding", async (path) => {
    const { assets, api, env } = setup();
    expect(isForwarded(new URL(`${WEB}${path}`).pathname)).toBe(true);
    const res = await worker.fetch(new Request(`${WEB}${path}`, { headers: { cookie: "session=abc" } }), env);
    expect(await res.json()).toEqual({ ok: true });
    expect(assets.seen).toHaveLength(0);
    const upstream = only(api.seen);
    expect(upstream.url).toBe(`${API_URL}${path}`);
    expect(upstream.method).toBe("GET");
    expect(upstream.redirect).toBe("manual");
    expect(upstream.headers.get("cookie")).toBe("session=abc");
    expect(upstream.headers.get("x-forwarded-host")).toBe("prunae.test");
    expect(upstream.headers.get("x-forwarded-proto")).toBe("https");
  });

  it("keeps the method, headers and body of a POST", async () => {
    const { api, env } = setup();
    await worker.fetch(
      new Request(`${WEB}/api/auth/sign-in/social`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: WEB },
        body: JSON.stringify({ provider: "github" }),
      }),
      env,
    );
    const upstream = only(api.seen);
    expect(upstream.method).toBe("POST");
    expect(upstream.headers.get("content-type")).toBe("application/json");
    expect(await upstream.json()).toEqual({ provider: "github" });
  });

  it("passes OAuth redirects back to the browser untouched", async () => {
    const { env } = setup();
    env.API = binding(
      () => new Response(null, { status: 302, headers: { location: "https://github.com/login/oauth/authorize" } }),
    ).fetcher;
    const res = await worker.fetch(new Request(`${WEB}/api/auth/callback/github?code=x`), env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://github.com/login/oauth/authorize");
  });
});

describe("web worker: origin checks", () => {
  it("accepts a same-origin Origin and rewrites it to the API's origin", async () => {
    const { api, env } = setup();
    const res = await worker.fetch(new Request(`${WEB}/api/query`, { method: "POST", headers: { origin: WEB } }), env);
    expect(res.status).toBe(200);
    expect(only(api.seen).headers.get("origin")).toBe(API_URL);
  });

  it.each(["/api/auth/sign-out", "/ws", "/traces/rev_1"])("rejects a cross-site Origin on %s", async (path) => {
    const { api, env } = setup();
    const res = await worker.fetch(
      new Request(`${WEB}${path}`, { method: "POST", headers: { origin: "https://evil.test" } }),
      env,
    );
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("Forbidden");
    expect(api.seen).toHaveLength(0);
  });

  it("leaves the Origin of integration paths alone", async () => {
    const { api, env } = setup();
    await worker.fetch(new Request(`${WEB}/mcp`, { method: "POST", headers: { origin: "https://client.test" } }), env);
    expect(only(api.seen).headers.get("origin")).toBe("https://client.test");
  });
});

describe("web worker: without a service binding", () => {
  it("falls back to fetch against PRUNAE_API_URL", async () => {
    const { assets, env } = setup({ bindApi: false });
    const seen: Request[] = [];
    vi.stubGlobal("fetch", async (request: Request) => {
      seen.push(request);
      return new Response("from api");
    });
    const url = new URL(`${WEB}/api/auth/get-session?disableCookieCache=true`);
    const res = await forward(new Request(url, { headers: { origin: WEB } }), url, env);
    expect(await res.text()).toBe("from api");
    expect(assets.seen).toHaveLength(0);
    const upstream = only(seen);
    expect(upstream.url).toBe(`${API_URL}/api/auth/get-session?disableCookieCache=true`);
    expect(upstream.headers.get("origin")).toBe(API_URL);
    expect(upstream.headers.get("x-forwarded-host")).toBe("prunae.test");
    expect(upstream.redirect).toBe("manual");
  });
});
