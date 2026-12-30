/**
 * OSV (https://osv.dev) advisory lookup for the dependencies a PR adds or bumps: pure `fetch`, no scanner binary.
 *
 * 1. `POST https://api.osv.dev/v1/querybatch` with one query per `(ecosystem, name, version)`; the batch answer only
 *    carries advisory ids (paged per query with `next_page_token`).
 * 2. `GET https://api.osv.dev/v1/vulns/{id}` for each distinct id (bounded), for the summary, severity, aliases and
 *    the version that fixes the installed one.
 *
 * Severity comes from the GitHub-reviewed `database_specific.severity` when present, else from the highest CVSS v3
 * base score among `severity[]` vectors (computed here), else `unknown`.
 */
import type { ChangedDependency } from "@freecorps/prunae-core";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export const OSV_API_BASE = "https://api.osv.dev/v1";
/** OSV accepts at most 1 000 queries per batch. */
export const OSV_BATCH_LIMIT = 1_000;

export type AdvisorySeverity = "critical" | "high" | "medium" | "low" | "unknown";

export interface Advisory {
  id: string;
  ecosystem: string;
  package: string;
  version: string;
  severity: AdvisorySeverity;
  summary: string;
  fixedVersion?: string;
  aliases: string[];
  /** Manifest path and line of the dependency the advisory applies to. */
  path: string;
  line: number;
}

export interface OsvOptions {
  fetch?: FetchLike;
  apiBase?: string;
  /** Advisory detail requests per check (default 40). */
  maxDetails?: number;
  /** Per-request timeout (default 10 s). */
  timeoutMs?: number;
}

export class OsvError extends Error {
  override name = "OsvError";
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// CVSS v3.x base score
// ---------------------------------------------------------------------------------------------------------------

const CVSS3: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  AV: { N: 0.85, A: 0.62, L: 0.55, P: 0.2 },
  AC: { L: 0.77, H: 0.44 },
  UI: { N: 0.85, R: 0.62 },
  C: { H: 0.56, L: 0.22, N: 0 },
  I: { H: 0.56, L: 0.22, N: 0 },
  A: { H: 0.56, L: 0.22, N: 0 },
};

function roundUp(value: number): number {
  const int = Math.round(value * 100_000);
  return int % 10_000 === 0 ? int / 100_000 : (Math.floor(int / 10_000) + 1) / 10;
}

/** The CVSS v3.0 / v3.1 base score of a vector string (`CVSS:3.1/AV:N/AC:L/…`), or `null` when it is not one. */
export function cvss3BaseScore(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null;
  const metrics = new Map(vector.split("/").slice(1).map((part) => part.split(":") as [string, string]));
  const scope = metrics.get("S");
  const pr = metrics.get("PR");
  const get = (key: string) => CVSS3[key]?.[metrics.get(key) ?? ""];
  const av = get("AV");
  const ac = get("AC");
  const ui = get("UI");
  const c = get("C");
  const i = get("I");
  const a = get("A");
  if (av === undefined || ac === undefined || ui === undefined || c === undefined || i === undefined || a === undefined) return null;
  if ((scope !== "U" && scope !== "C") || (pr !== "N" && pr !== "L" && pr !== "H")) return null;
  const changed = scope === "C";
  const prValue = pr === "N" ? 0.85 : pr === "L" ? (changed ? 0.68 : 0.62) : changed ? 0.5 : 0.27;
  const iss = 1 - (1 - c) * (1 - i) * (1 - a);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15 : 6.42 * iss;
  if (impact <= 0) return 0;
  const exploitability = 8.22 * av * ac * prValue * ui;
  return changed ? roundUp(Math.min(1.08 * (impact + exploitability), 10)) : roundUp(Math.min(impact + exploitability, 10));
}

export function severityOfScore(score: number): AdvisorySeverity {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  if (score > 0) return "low";
  return "unknown";
}

// ---------------------------------------------------------------------------------------------------------------
// Advisory parsing
// ---------------------------------------------------------------------------------------------------------------

type Json = { readonly [key: string]: unknown };

function obj(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const LABEL_SEVERITY: Readonly<Record<string, AdvisorySeverity>> = {
  CRITICAL: "critical",
  HIGH: "high",
  MODERATE: "medium",
  MEDIUM: "medium",
  LOW: "low",
};

/** Severity of an OSV vulnerability record. */
export function advisorySeverity(vuln: Json): AdvisorySeverity {
  const label = obj(vuln.database_specific)?.severity;
  if (typeof label === "string" && LABEL_SEVERITY[label.toUpperCase()]) return LABEL_SEVERITY[label.toUpperCase()] as AdvisorySeverity;
  let best = -1;
  for (const entry of arr(vuln.severity)) {
    const score = obj(entry)?.score;
    if (typeof score !== "string") continue;
    const value = /^\d+(?:\.\d+)?$/.test(score) ? Number(score) : cvss3BaseScore(score);
    if (value !== null && value > best) best = value;
  }
  for (const affected of arr(vuln.affected)) {
    const label2 = obj(obj(affected)?.ecosystem_specific)?.severity ?? obj(obj(affected)?.database_specific)?.severity;
    if (best < 0 && typeof label2 === "string" && LABEL_SEVERITY[label2.toUpperCase()]) return LABEL_SEVERITY[label2.toUpperCase()] as AdvisorySeverity;
  }
  return best >= 0 ? severityOfScore(best) : "unknown";
}

function samePackage(ecosystem: string, a: string, b: string): boolean {
  if (ecosystem === "PyPI") return a.toLowerCase().replace(/[-_.]+/g, "-") === b.toLowerCase().replace(/[-_.]+/g, "-");
  return a === b;
}

/** Pre-release spellings in the order they sort; a release sorts after them and a PyPI `post` after the release. */
const PRE_RELEASE: Readonly<Record<string, number>> = { dev: 0, a: 1, alpha: 1, b: 2, beta: 2, c: 3, rc: 3, pre: 3, preview: 3 };
const POST_RELEASE: ReadonlySet<string> = new Set(["post", "rev", "r"]);

/** Orders two versions of one ecosystem: SemVer 2, or for PyPI the usual PEP 440 forms (`1!2.0rc1`, `2.0.post1`). */
export function compareVersions(ecosystem: string, a: string, b: string): number {
  const python = ecosystem === "PyPI";
  const read = (version: string) => {
    const [, epoch = "0", release = "0", rest = ""] = /^v?(?:(\d+)!)?(\d+(?:\.\d+)*)(.*)$/.exec(version.trim().toLowerCase().replace(/\+.*$/, "")) ?? [];
    return { release: [epoch, ...release.split(".")].map(Number), rest: rest.match(python ? /[a-z]+|\d+/g : /[^.-][^.]*/g) ?? [] };
  };
  const x = read(a);
  const y = read(b);
  for (let i = 0; i < Math.max(x.release.length, y.release.length); i += 1) {
    const diff = (x.release[i] ?? 0) - (y.release[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (python) {
    const rank = (tag: string | undefined) => (tag === undefined ? 4 : POST_RELEASE.has(tag) ? 5 : (PRE_RELEASE[tag] ?? 3));
    return rank(x.rest[0]) - rank(y.rest[0]) || Number(x.rest[1] ?? 0) - Number(y.rest[1] ?? 0);
  }
  if (x.rest.length === 0 || y.rest.length === 0) return y.rest.length - x.rest.length;
  for (let i = 0; i < Math.max(x.rest.length, y.rest.length); i += 1) {
    const [p, q] = [x.rest[i], y.rest[i]];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1;
    if (p === q) continue;
    const [m, n] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    return m && n ? Number(p) - Number(q) : m !== n ? (m ? -1 : 1) : p < q ? -1 : 1;
  }
  return 0;
}

/**
 * The version that fixes the installed one: the `fixed` event that ends the affected range it is in. An advisory that
 * lists it outside every range gives the lowest later fix. `undefined` when nothing newer fixes it.
 */
export function fixedVersionFor(vuln: Json, dep: Pick<ChangedDependency, "ecosystem" | "name" | "version">): string | undefined {
  const compare = (a: string, b: string) => compareVersions(dep.ecosystem, a, b);
  const later: string[] = [];
  for (const affected of arr(vuln.affected)) {
    const pkg = obj(obj(affected)?.package);
    if (pkg && (pkg.ecosystem !== dep.ecosystem || typeof pkg.name !== "string" || !samePackage(dep.ecosystem, pkg.name, dep.name))) continue;
    for (const range of arr(obj(affected)?.ranges)) {
      // A GIT range holds commits, not versions.
      if (obj(range)?.type === "GIT") continue;
      const events = arr(obj(range)?.events).flatMap((event) =>
        Object.entries(obj(event) ?? {}).flatMap(([kind, version]) => (typeof version === "string" && version !== "" ? [{ kind, version }] : [])));
      events.sort((a, b) => compare(a.version, b.version));
      const reached = events.filter((e) => compare(e.version, dep.version) <= 0).at(-1);
      const next = events.find((e) => compare(e.version, dep.version) > 0);
      if (reached?.kind === "introduced") return next?.kind === "fixed" ? next.version : undefined;
      later.push(...events.filter((e) => e.kind === "fixed" && compare(e.version, dep.version) > 0).map((e) => e.version));
    }
  }
  return later.sort(compare)[0];
}

const SEVERITY_RANK: Readonly<Record<AdvisorySeverity, number>> = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };

export function compareAdvisories(a: Advisory, b: Advisory): number {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.package.localeCompare(b.package) || a.id.localeCompare(b.id);
}

// ---------------------------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------------------------

/** The version OSV matches against its SEMVER ranges (Go's `v` prefix is already stripped by the extractor). */
function osvVersion(dep: ChangedDependency): string {
  return dep.version;
}

async function request(doFetch: FetchLike, url: string, init: RequestInit, timeoutMs: number): Promise<Json> {
  let response: Response;
  try {
    response = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new OsvError(`OSV request failed: ${error instanceof Error ? error.name : "network error"}`, 0);
  }
  if (!response.ok) throw new OsvError(`OSV ${new URL(url).pathname} returned HTTP ${response.status}`, response.status);
  const body = obj(await response.json().catch(() => null));
  if (!body) throw new OsvError("OSV returned a non-JSON body", response.status);
  return body;
}

/**
 * Advisories affecting `dependencies` (one entry per advisory × dependency), most severe first. Throws
 * {@link OsvError} when OSV cannot be reached; a failed detail lookup keeps the advisory with `unknown` severity.
 */
export async function queryOsvAdvisories(dependencies: readonly ChangedDependency[], options: OsvOptions = {}): Promise<Advisory[]> {
  const deps = dependencies.slice(0, OSV_BATCH_LIMIT);
  if (deps.length === 0) return [];
  const doFetch: FetchLike = options.fetch ?? ((url, init) => fetch(url, init));
  const base = (options.apiBase ?? OSV_API_BASE).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 10_000;
  const headers = { "content-type": "application/json", accept: "application/json" };

  // Advisory ids per dependency, following each query's `next_page_token`.
  const idsPerDep: string[][] = deps.map(() => []);
  let pending = deps.map((dep, index) => ({ index, query: { version: osvVersion(dep), package: { name: dep.name, ecosystem: dep.ecosystem } } as Record<string, unknown> }));
  for (let page = 0; pending.length > 0 && page < 5; page += 1) {
    const body = await request(doFetch, `${base}/querybatch`, { method: "POST", headers, body: JSON.stringify({ queries: pending.map((p) => p.query) }) }, timeoutMs);
    const results = arr(body.results);
    const next: typeof pending = [];
    pending.forEach((p, k) => {
      const result = obj(results[k]);
      for (const vuln of arr(result?.vulns)) {
        const id = obj(vuln)?.id;
        if (typeof id === "string" && !idsPerDep[p.index]?.includes(id)) idsPerDep[p.index]?.push(id);
      }
      const token = result?.next_page_token;
      if (typeof token === "string" && token !== "") next.push({ index: p.index, query: { ...p.query, page_token: token } });
    });
    pending = next;
  }

  const ids = [...new Set(idsPerDep.flat())];
  const details = new Map<string, Json | null>();
  const maxDetails = Math.max(0, options.maxDetails ?? 40);
  await Promise.all(
    ids.map(async (id, k) => {
      if (k >= maxDetails) {
        details.set(id, null);
        return;
      }
      try {
        details.set(id, await request(doFetch, `${base}/vulns/${encodeURIComponent(id)}`, { method: "GET", headers: { accept: "application/json" } }, timeoutMs));
      } catch {
        details.set(id, null);
      }
    }),
  );

  const out: Advisory[] = [];
  deps.forEach((dep, index) => {
    for (const id of idsPerDep[index] ?? []) {
      const vuln = details.get(id) ?? null;
      const summary = typeof vuln?.summary === "string" && vuln.summary.trim() !== "" ? vuln.summary : typeof vuln?.details === "string" ? vuln.details : "";
      const fixed = vuln ? fixedVersionFor(vuln, dep) : undefined;
      const aliases = arr(vuln?.aliases).filter((a): a is string => typeof a === "string").slice(0, 10);
      out.push({
        id,
        ecosystem: dep.ecosystem,
        package: dep.name,
        version: dep.version,
        severity: vuln ? advisorySeverity(vuln) : "unknown",
        summary: summary.replace(/\s+/g, " ").trim().slice(0, 300) || id,
        ...(fixed !== undefined ? { fixedVersion: fixed } : {}),
        aliases,
        path: dep.path,
        line: dep.line,
      });
    }
  });
  return out.sort(compareAdvisories);
}
