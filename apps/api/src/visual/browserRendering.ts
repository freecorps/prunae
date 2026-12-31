/**
 * Visual PR review over Cloudflare Browser Rendering's REST API: pure `fetch`, no Puppeteer binding, no subprocess.
 *
 * For each configured route of a preview deployment and each viewport (desktop 1440×900, mobile 390×844):
 *
 * 1. `POST /accounts/{accountId}/browser-rendering/snapshot` renders the page in a real Chromium and returns a PNG
 *    screenshot plus the rendered HTML. A diagnostics script is injected (`addScriptTag`) that records
 *    `console.error` / `console.warn`, uncaught errors, unhandled rejections and every resource the page loaded with a
 *    4xx/5xx `responseStatus` (Resource Timing, buffered from navigation start) into a JSON `<script>` element, which
 *    is read back out of the returned HTML.
 * 2. The route's document itself is requested once (`GET`, no credentials) so a 4xx/5xx page is reported even when
 *    the renderer shows an error page.
 *
 * Screenshots go to R2 at `visual/<org>/<repo>/<pr>/<sha>/<viewport>-<route>.png`. When Browser Rendering is not
 * configured (`CLOUDFLARE_ACCOUNT_ID` / `CLOUDFLARE_API_TOKEN`), {@link runVisualCheck} reports
 * `skipped_unconfigured` without any network call.
 *
 * An optional vision pass sends desktop screenshots to a Workers AI vision model (same account and token) with the
 * PR's changed UI files, and keeps its short assessment.
 */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
export const DEFAULT_VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

export interface Viewport {
  name: "desktop" | "mobile";
  width: number;
  height: number;
  deviceScaleFactor?: number;
  isMobile?: boolean;
}

export const VIEWPORTS: readonly Viewport[] = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844, deviceScaleFactor: 2, isMobile: true },
];

export interface BrowserRenderingConfig {
  accountId: string;
  apiToken: string;
  /** Defaults to the Cloudflare API base. */
  apiBase?: string;
}

/** The configuration, or `null` when either credential is missing or blank. */
export function browserRenderingConfig(env: Readonly<Record<string, unknown>>): BrowserRenderingConfig | null {
  const accountId = typeof env.CLOUDFLARE_ACCOUNT_ID === "string" ? env.CLOUDFLARE_ACCOUNT_ID.trim() : "";
  const apiToken = typeof env.CLOUDFLARE_API_TOKEN === "string" ? env.CLOUDFLARE_API_TOKEN.trim() : "";
  return accountId && apiToken ? { accountId, apiToken } : null;
}

export class BrowserRenderingError extends Error {
  override name = "BrowserRenderingError";
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Routes and keys
// ---------------------------------------------------------------------------------------------------------------

/** `/`, `/pricing`, `pricing?x=1` → normalized absolute paths; full URLs, `..`, and duplicates dropped; at most `max`. */
export function normalizeRoutes(routes: readonly unknown[] | null | undefined, max = 5): string[] {
  const out: string[] = [];
  for (const route of routes ?? []) {
    if (typeof route !== "string") continue;
    let r = route.trim();
    if (r === "" || /^[a-z][a-z0-9+.-]*:/i.test(r) || r.startsWith("//") || r.includes("..") || /[\s\\]/.test(r)) continue;
    if (!r.startsWith("/")) r = `/${r}`;
    if (!out.includes(r)) out.push(r);
    if (out.length >= max) break;
  }
  return out.length > 0 ? out : ["/"];
}

/** File-name-safe slug of a route: `/` → `root`, `/pricing/plans?x=1` → `pricing-plans-x-1`. */
export function routeSlug(route: string): string {
  const slug = route
    .replace(/^\/+|\/+$/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
  return slug === "" ? "root" : slug;
}

const seg = (value: string | number) => encodeURIComponent(String(value));

export function screenshotKey(org: string, repo: string, prNumber: number, sha: string, viewport: string, route: string): string {
  return `visual/${seg(org)}/${seg(repo)}/${seg(prNumber)}/${seg(sha)}/${seg(viewport)}-${seg(routeSlug(route))}.png`;
}

export function visualReportKey(org: string, repo: string, prNumber: number, sha: string): string {
  return `visual/${seg(org)}/${seg(repo)}/${seg(prNumber)}/${seg(sha)}/report.json`;
}

/**
 * `https://preview.example.dev/pr-7/` + `/pricing` → `https://preview.example.dev/pr-7/pricing` (the preview's own
 * origin only). A preview may live below the root of its host; an HTML file name at the end is not part of that base.
 */
export function routeUrl(previewUrl: string, route: string): string {
  const base = new URL(previewUrl);
  const path = base.pathname.replace(/\/[^/]*\.html?$/i, "/");
  const url = new URL(route === "/" ? path : path.replace(/\/+$/, "") + route, base.origin);
  if (url.origin !== base.origin) throw new BrowserRenderingError(`route ${route} leaves the preview origin`, 0);
  return url.toString();
}

/** Only public `https:` preview URLs (no credentials, no IP literals of private ranges, no localhost). */
export function isSafePreviewUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) return false;
  if (/^(?:10|127|0)\.|^169\.254\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return false;
  if (host.startsWith("[")) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------------------------
// Diagnostics script
// ---------------------------------------------------------------------------------------------------------------

export const DIAGNOSTICS_ELEMENT_ID = "__prunae_diagnostics";

/**
 * Injected into the page: buffers console errors, uncaught errors and failed resources, and keeps them serialized in
 * `<script type="application/json" id="__prunae_diagnostics">` so the rendered HTML carries them back.
 */
export const DIAGNOSTICS_SCRIPT = `(() => {
  const id = ${JSON.stringify(DIAGNOSTICS_ELEMENT_ID)};
  const state = { console: [], pageErrors: [], network: [] };
  const text = (v) => { try { return typeof v === "string" ? v : v instanceof Error ? (v.stack || v.message) : JSON.stringify(v); } catch { return String(v); } };
  const flush = () => {
    let el = document.getElementById(id);
    if (!el) { el = document.createElement("script"); el.type = "application/json"; el.id = id; (document.body || document.documentElement).appendChild(el); }
    el.textContent = JSON.stringify(state).replace(/</g, "\\\\u003c");
  };
  for (const level of ["error", "warn"]) {
    const original = console[level].bind(console);
    console[level] = (...args) => { if (state.console.length < 50) state.console.push({ level, message: args.map(text).join(" ").slice(0, 1000) }); flush(); original(...args); };
  }
  addEventListener("error", (e) => { if (e && e.message && state.pageErrors.length < 50) { state.pageErrors.push(String(e.message).slice(0, 1000)); flush(); } });
  addEventListener("unhandledrejection", (e) => { if (state.pageErrors.length < 50) { state.pageErrors.push(("Unhandled rejection: " + text(e.reason)).slice(0, 1000)); flush(); } });
  const record = (entry) => { const status = entry.responseStatus || 0; if (status >= 400 && state.network.length < 100) { state.network.push({ url: entry.name, status, type: entry.initiatorType }); flush(); } };
  try { new PerformanceObserver((list) => list.getEntries().forEach(record)).observe({ type: "resource", buffered: true }); } catch {}
  try { performance.getEntriesByType("resource").forEach(record); } catch {}
  flush();
})();`;

export interface PageDiagnostics {
  console: { level: string; message: string }[];
  pageErrors: string[];
  network: { url: string; status: number; type?: string }[];
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The diagnostics JSON embedded in rendered HTML, or empty diagnostics when the script never ran. */
export function readDiagnostics(html: string): PageDiagnostics {
  const empty: PageDiagnostics = { console: [], pageErrors: [], network: [] };
  const match = new RegExp(`<script[^>]*id=["']?${DIAGNOSTICS_ELEMENT_ID}["']?[^>]*>([\\s\\S]*?)</script>`, "i").exec(html);
  if (!match) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1] ?? "");
  } catch {
    try {
      parsed = JSON.parse(decodeHtmlEntities(match[1] ?? ""));
    } catch {
      return empty;
    }
  }
  if (typeof parsed !== "object" || parsed === null) return empty;
  const o = parsed as Record<string, unknown>;
  const consoleEntries = Array.isArray(o.console) ? o.console : [];
  const pageErrors = Array.isArray(o.pageErrors) ? o.pageErrors : [];
  const network = Array.isArray(o.network) ? o.network : [];
  return {
    console: consoleEntries
      .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
      .map((c) => ({ level: String(c.level ?? "error"), message: String(c.message ?? "").slice(0, 1_000) })),
    pageErrors: pageErrors.map((e) => String(e).slice(0, 1_000)),
    network: network
      .filter((n): n is Record<string, unknown> => typeof n === "object" && n !== null && typeof n.status === "number")
      .map((n) => ({ url: String(n.url ?? "").slice(0, 2_000), status: n.status as number, ...(typeof n.type === "string" ? { type: n.type } : {}) })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// REST client
// ---------------------------------------------------------------------------------------------------------------

function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** `true` when `bytes` start with the PNG signature. */
export function isPng(bytes: Uint8Array): boolean {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return bytes.length >= 8 && sig.every((b, i) => bytes[i] === b);
}

export interface RouteSnapshot {
  screenshot: Uint8Array;
  html: string;
  diagnostics: PageDiagnostics;
}

export interface BrowserRenderingClientOptions extends BrowserRenderingConfig {
  fetch?: FetchLike;
  /** Per-request timeout (default 45 s). */
  timeoutMs?: number;
}

export class BrowserRenderingClient {
  readonly #config: BrowserRenderingConfig;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(options: BrowserRenderingClientOptions) {
    this.#config = { accountId: options.accountId, apiToken: options.apiToken, ...(options.apiBase ? { apiBase: options.apiBase } : {}) };
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 45_000;
  }

  #endpoint(path: string): string {
    const base = (this.#config.apiBase ?? CLOUDFLARE_API_BASE).replace(/\/+$/, "");
    return `${base}/accounts/${encodeURIComponent(this.#config.accountId)}/${path}`;
  }

  async #post(path: string, body: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint(path), {
        method: "POST",
        headers: { authorization: `Bearer ${this.#config.apiToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      throw new BrowserRenderingError(`Cloudflare ${path} request failed: ${error instanceof Error ? error.name : "network error"}`, 0);
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300).replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
      throw new BrowserRenderingError(`Cloudflare ${path} returned HTTP ${response.status}${detail ? `: ${detail}` : ""}`, response.status);
    }
    return response;
  }

  /** Renders `url` in `viewport`: PNG screenshot + rendered HTML + injected diagnostics. */
  async snapshot(url: string, viewport: Viewport): Promise<RouteSnapshot> {
    const response = await this.#post("browser-rendering/snapshot", {
      url,
      viewport: {
        width: viewport.width,
        height: viewport.height,
        ...(viewport.deviceScaleFactor !== undefined ? { deviceScaleFactor: viewport.deviceScaleFactor } : {}),
        ...(viewport.isMobile !== undefined ? { isMobile: viewport.isMobile } : {}),
      },
      gotoOptions: { waitUntil: "networkidle2", timeout: 30_000 },
      addScriptTag: [{ content: DIAGNOSTICS_SCRIPT }],
      waitForTimeout: 1_000,
      screenshotOptions: { type: "png", fullPage: false },
    });
    const body = (await response.json().catch(() => null)) as { success?: boolean; result?: { screenshot?: unknown; content?: unknown }; errors?: unknown } | null;
    const screenshot = typeof body?.result?.screenshot === "string" ? decodeBase64(body.result.screenshot) : null;
    if (!body?.success || !screenshot || !isPng(screenshot)) {
      throw new BrowserRenderingError("Cloudflare snapshot returned no PNG screenshot", response.status);
    }
    const html = typeof body.result?.content === "string" ? body.result.content : "";
    return { screenshot, html, diagnostics: readDiagnostics(html) };
  }

  /** One Workers AI vision call over a PNG; returns the model's text. */
  async vision(model: string, png: Uint8Array, prompt: string): Promise<string> {
    const response = await this.#post(`ai/run/${model.split("/").map(encodeURIComponent).join("/")}`, {
      prompt,
      image: [...png],
      max_tokens: 400,
    });
    const body = (await response.json().catch(() => null)) as { result?: { response?: unknown; description?: unknown } } | null;
    const text = body?.result?.response ?? body?.result?.description;
    return typeof text === "string" ? text.trim() : "";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------------------------

export interface VisualIssue {
  viewport: string;
  route: string;
  message: string;
}

export interface VisualNetworkFailure {
  viewport: string;
  route: string;
  url: string;
  status: number;
  method?: string;
}

export interface VisualScreenshot {
  viewport: string;
  route: string;
  r2Key: string;
  width: number;
  height: number;
  bytes: number;
}

export interface VisualCheckInput {
  org: string;
  repo: string;
  prNumber: number;
  headSha: string;
  previewUrl: string;
  routes: readonly string[];
  /** Changed UI files, quoted to the vision model. */
  changedFiles?: readonly string[];
  /** Run the vision pass on desktop screenshots (needs `config`). */
  vision?: boolean | { model?: string; maxScreenshots?: number };
}

export interface VisualCheckDeps {
  config: BrowserRenderingConfig | null;
  /** Transport for the Cloudflare API and the preview document probes. */
  fetch?: FetchLike;
  /** Where screenshots are stored (an R2 bucket). */
  bucket: { put(key: string, value: Uint8Array | string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown> };
  viewports?: readonly Viewport[];
}

export type VisualCheckResult =
  | { status: "skipped_unconfigured"; reason: string }
  | {
      status: "completed";
      routes: string[];
      screenshots: VisualScreenshot[];
      consoleErrors: VisualIssue[];
      pageErrors: VisualIssue[];
      networkFailures: VisualNetworkFailure[];
      failures: VisualIssue[];
      visionSummary?: string;
      issueCount: number;
    };

const MAX_ISSUES = 50;

function pushCapped<T>(list: T[], item: T): void {
  if (list.length < MAX_ISSUES) list.push(item);
}

/** Inspects every route in every viewport. Errors of one route never fail the others (they become `failures`). */
export async function runVisualCheck(input: VisualCheckInput, deps: VisualCheckDeps): Promise<VisualCheckResult> {
  if (!deps.config) {
    return { status: "skipped_unconfigured", reason: "CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are not configured" };
  }
  const doFetch: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const client = new BrowserRenderingClient({ ...deps.config, fetch: doFetch });
  const viewports = deps.viewports ?? VIEWPORTS;
  const routes = normalizeRoutes(input.routes);
  const screenshots: VisualScreenshot[] = [];
  const consoleErrors: VisualIssue[] = [];
  const pageErrors: VisualIssue[] = [];
  const networkFailures: VisualNetworkFailure[] = [];
  const failures: VisualIssue[] = [];
  const desktopShots: { route: string; png: Uint8Array }[] = [];

  for (const route of routes) {
    const url = routeUrl(input.previewUrl, route);
    // The document itself: a 404 / 500 page renders fine but is still a broken route.
    try {
      const response = await doFetch(url, { method: "GET", redirect: "follow", signal: AbortSignal.timeout(15_000) });
      if (response.status >= 400) pushCapped(networkFailures, { viewport: "document", route, url, status: response.status, method: "GET" });
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      pushCapped(failures, { viewport: "document", route, message: `preview unreachable: ${error instanceof Error ? error.name : "error"}` });
    }

    for (const viewport of viewports) {
      let snap: RouteSnapshot;
      try {
        snap = await client.snapshot(url, viewport);
      } catch (error) {
        pushCapped(failures, { viewport: viewport.name, route, message: error instanceof Error ? error.message.slice(0, 500) : "render failed" });
        continue;
      }
      const r2Key = screenshotKey(input.org, input.repo, input.prNumber, input.headSha, viewport.name, route);
      await deps.bucket.put(r2Key, snap.screenshot, { httpMetadata: { contentType: "image/png" } });
      screenshots.push({ viewport: viewport.name, route, r2Key, width: viewport.width, height: viewport.height, bytes: snap.screenshot.length });
      if (viewport.name === "desktop") desktopShots.push({ route, png: snap.screenshot });
      for (const entry of snap.diagnostics.console) {
        if (entry.level === "error") pushCapped(consoleErrors, { viewport: viewport.name, route, message: entry.message });
      }
      for (const message of snap.diagnostics.pageErrors) pushCapped(pageErrors, { viewport: viewport.name, route, message });
      for (const failure of snap.diagnostics.network) {
        if (networkFailures.some((n) => n.url === failure.url && n.status === failure.status && n.route === route)) continue;
        pushCapped(networkFailures, { viewport: viewport.name, route, url: failure.url, status: failure.status });
      }
    }
  }

  let visionSummary: string | undefined;
  if (input.vision && desktopShots.length > 0) {
    const options = typeof input.vision === "object" ? input.vision : {};
    const model = options.model ?? DEFAULT_VISION_MODEL;
    const files = (input.changedFiles ?? []).slice(0, 20).join(", ");
    const notes: string[] = [];
    for (const shot of desktopShots.slice(0, Math.max(1, options.maxScreenshots ?? 2))) {
      try {
        const text = await client.vision(
          model,
          shot.png,
          `You are reviewing a pull request's preview deployment, route ${shot.route}. Changed files: ${files || "unknown"}. ` +
            "List only concrete visual defects (overlapping or clipped elements, broken layout, missing images, unreadable contrast, error screens). " +
            "Answer `No visual defects.` when the page looks correct. At most 5 short bullet points.",
        );
        if (text) notes.push(`${shot.route}: ${text.slice(0, 1_000)}`);
      } catch (error) {
        notes.push(`${shot.route}: vision pass failed (${error instanceof Error ? error.message.slice(0, 200) : "error"})`);
      }
    }
    if (notes.length > 0) visionSummary = notes.join("\n").slice(0, 4_000);
  }

  return {
    status: "completed",
    routes,
    screenshots,
    consoleErrors,
    pageErrors,
    networkFailures,
    failures,
    ...(visionSummary !== undefined ? { visionSummary } : {}),
    issueCount: consoleErrors.length + pageErrors.length + networkFailures.length + failures.length,
  };
}

/** Markdown summary of a visual check (PR comment / check-run text). Screenshot links point at `screenshotUrl`. */
export function renderVisualSummary(
  result: Extract<VisualCheckResult, { status: "completed" }>,
  previewUrl: string,
  screenshotUrl?: (key: string) => string,
): string {
  const lines = [`### 🖼️ Prunae visual check — ${result.issueCount === 0 ? "no runtime issues" : `${result.issueCount} issue(s)`}`, ""];
  lines.push(`Preview: ${previewUrl} · routes ${result.routes.map((r) => `\`${r}\``).join(", ")} · desktop 1440×900 and mobile 390×844`);
  const section = (title: string, items: string[]) => {
    if (items.length === 0) return;
    lines.push("", `**${title}**`, ...items.slice(0, 15).map((i) => `- ${i}`));
    if (items.length > 15) lines.push(`- … and ${items.length - 15} more`);
  };
  const code = (s: string) => `\`${s.replace(/`/g, "'").replace(/\s+/g, " ").slice(0, 200)}\``;
  section("Console errors", result.consoleErrors.map((i) => `${i.route} (${i.viewport}): ${code(i.message)}`));
  section("Uncaught page errors", result.pageErrors.map((i) => `${i.route} (${i.viewport}): ${code(i.message)}`));
  section("Failed requests", result.networkFailures.map((n) => `${n.route} (${n.viewport}): HTTP ${n.status} ${code(n.url)}`));
  section("Not rendered", result.failures.map((f) => `${f.route} (${f.viewport}): ${f.message}`));
  if (result.visionSummary) lines.push("", "**Vision pass**", "", result.visionSummary);
  if (screenshotUrl && result.screenshots.length > 0) {
    lines.push("", "**Screenshots**", ...result.screenshots.map((s) => `- [${s.route} · ${s.viewport}](${screenshotUrl(s.r2Key)})`));
  }
  return lines.join("\n");
}
