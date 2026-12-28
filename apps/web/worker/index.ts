// Production front door for the Prunae dashboard (Cloudflare Workers static assets): serves dist/ and forwards the
// API's paths to the Prunae API Worker, so the app, Better Auth's cookie session and the Ember socket share one origin
// (no CORS, HttpOnly session cookie). Everything else is the SPA (assets.not_found_handling).

/** The slice of a Workers `Fetcher` (assets or service binding) this proxy uses. */
export interface Fetcher {
  fetch(request: Request): Promise<Response>;
}

export interface Env {
  ASSETS: Fetcher;
  /** Service binding to the Prunae API Worker (preferred: no public hop). */
  API?: Fetcher;
  /** The API's public URL (always needed: it is the Origin Better Auth trusts and the fallback upstream). */
  PRUNAE_API_URL: string;
}

/** The slice of a Workers `ExportedHandler` this module implements. */
export interface ExportedHandler<E> {
  fetch(request: Request, env: E): Promise<Response>;
}

/** Paths the browser app calls itself: cookie-authenticated, so their Origin is checked. */
const BROWSER = /^\/(?:(?:api|traces)\/|ws$)/;
/** Public, webhook and integration paths (GitHub webhooks, MCP clients, the CLI, README badges, probes). */
const INTEGRATION = /^\/(?:(?:webhooks|badges|local-reviews)\/|(?:mcp|health|status)$)/;

export function isForwarded(pathname: string): boolean {
  return BROWSER.test(pathname) || INTEGRATION.test(pathname);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!isForwarded(url.pathname)) return env.ASSETS.fetch(request);
    return forward(request, url, env);
  },
} satisfies ExportedHandler<Env>;

export async function forward(request: Request, url: URL, env: Env): Promise<Response> {
  const api = new URL(env.PRUNAE_API_URL);
  const target = new URL(url.pathname + url.search, api);
  const headers = new Headers(request.headers);
  // Browser calls: accept only this site's own pages, then present the API's origin (which Better Auth trusts).
  // Cross-site requests keep failing as they would against the API directly.
  const origin = request.headers.get("origin");
  if (origin !== null && BROWSER.test(url.pathname)) {
    if (origin !== url.origin) return new Response("Forbidden", { status: 403 });
    headers.set("origin", api.origin);
  }
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(/:$/, ""));
  // Manual redirects: OAuth hops (GitHub sign-in, callbacks) and their Set-Cookie reach the browser untouched.
  const init: RequestInit & { duplex?: "half" } = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
    // Fetch-spec streaming upload (required by Node/undici, accepted by workerd).
    init.duplex = "half";
  }
  const upstream = new Request(target, init);
  return env.API ? env.API.fetch(upstream) : fetch(upstream);
}
