/**
 * GitHub App authentication on pure WebCrypto (`crypto.subtle`), safe for Cloudflare `workerd`.
 *
 * - Parses PKCS#8 (`BEGIN PRIVATE KEY`) and PKCS#1 (`BEGIN RSA PRIVATE KEY`) PEM keys. PKCS#1 keys are wrapped
 *   into a PKCS#8 `PrivateKeyInfo` DER structure in plain JS, because WebCrypto only imports PKCS#8.
 * - Signs RS256 App JWTs (`iat = now - 60`, `exp = now + 540`, `iss = appId`).
 * - Exchanges App JWTs for installation access tokens and caches them per installation, refreshing 5 minutes
 *   before expiry, deduplicating concurrent refreshes, and allowing explicit invalidation after a 401.
 *
 * Private keys, App JWTs and installation tokens never appear in thrown errors or logs.
 */

export const GITHUB_API_BASE_URL = "https://api.github.com";
export const GITHUB_API_VERSION = "2022-11-28";
export const GITHUB_USER_AGENT = "prunae";

/** Seconds subtracted from `now` for the JWT `iat`, to tolerate clock drift with GitHub. */
export const APP_JWT_BACKDATE_SECONDS = 60;
/** Seconds added to `now` for the JWT `exp`; GitHub rejects App JWTs that live longer than 10 minutes. */
export const APP_JWT_TTL_SECONDS = 540;
/** Installation tokens are refreshed when they have less than this much lifetime left. */
export const INSTALLATION_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
/** How long a caller waits on another caller's refresh before it starts its own. */
export const INSTALLATION_TOKEN_JOIN_MS = 5_000;

/** Minimal `fetch` shape so tests can inject a mock. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Clock returning milliseconds since the Unix epoch (same unit as `Date.now()`). */
export type Clock = () => number;

export type InstallationId = number | string;

export interface InstallationToken {
  /** The `ghs_…` installation access token. Treat as a secret. */
  token: string;
  /** Expiry in milliseconds since the Unix epoch. */
  expiresAt: number;
  permissions?: Record<string, string>;
  repositorySelection?: string;
}

export class GitHubAuthError extends Error {
  /** HTTP status; `0` for network errors, `undefined` when there is no status to report. */
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "GitHubAuthError";
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// PEM / DER
// ---------------------------------------------------------------------------------------------------------------

const PKCS8_LABEL = "PRIVATE KEY";
const PKCS1_LABEL = "RSA PRIVATE KEY";

/** DER encoding of AlgorithmIdentifier { rsaEncryption (1.2.840.113549.1.1.1), NULL }. */
const RSA_ALGORITHM_IDENTIFIER = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);
/** DER encoding of INTEGER 0 (PrivateKeyInfo version). */
const DER_VERSION_ZERO = new Uint8Array([0x02, 0x01, 0x00]);

/**
 * Normalizes a PEM string from an environment variable: strips surrounding quotes, turns literal `\n` / `\r\n`
 * escapes into real newlines and unifies line endings.
 */
export function normalizePem(raw: string): string {
  let pem = raw.trim();
  if (pem.length >= 2 && (pem.startsWith('"') || pem.startsWith("'")) && pem.endsWith(pem[0]!)) {
    pem = pem.slice(1, -1).trim();
  }
  return pem.replace(/\\r\\n|\\n|\\r/g, "\n").replace(/\r\n?/g, "\n");
}

function base64ToBytes(base64: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    throw new GitHubAuthError("GitHub App private key PEM body is not valid base64");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const bytes: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    bytes.unshift(remaining & 0xff);
    remaining = Math.floor(remaining / 256);
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Uint8Array): Uint8Array {
  const length = derLength(content.length);
  const out = new Uint8Array(1 + length.length + content.length);
  out[0] = tag;
  out.set(length, 1);
  out.set(content, 1 + length.length);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Wraps a PKCS#1 `RSAPrivateKey` DER blob into a PKCS#8 `PrivateKeyInfo` DER blob. */
export function wrapPkcs1InPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  if (pkcs1Der.length === 0 || pkcs1Der[0] !== 0x30) {
    throw new GitHubAuthError("GitHub App private key is not a valid PKCS#1 RSA private key");
  }
  return derTlv(0x30, concatBytes(DER_VERSION_ZERO, RSA_ALGORITHM_IDENTIFIER, derTlv(0x04, pkcs1Der)));
}

/**
 * Converts a PEM private key (PKCS#8 or PKCS#1, real newlines or literal `\n` escapes) into PKCS#8 DER bytes.
 * Errors never include key material.
 */
export function pemToPkcs8Der(pem: string): Uint8Array {
  const normalized = normalizePem(pem);
  const match = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(normalized);
  if (!match) {
    throw new GitHubAuthError("GitHub App private key is not a PEM-encoded private key");
  }
  const label = match[1];
  const body = (match[2] ?? "").replace(/\s+/g, "");
  if (body.length === 0) {
    throw new GitHubAuthError("GitHub App private key PEM body is empty");
  }
  const der = base64ToBytes(body);
  if (label === PKCS8_LABEL) {
    return der;
  }
  if (label === PKCS1_LABEL) {
    return wrapPkcs1InPkcs8(der);
  }
  throw new GitHubAuthError(
    "Unsupported GitHub App private key PEM type (expected BEGIN PRIVATE KEY or BEGIN RSA PRIVATE KEY)",
  );
}

/** Imports a GitHub App PEM private key as an RS256 (`RSASSA-PKCS1-v1_5` / SHA-256) signing key. */
export async function importGitHubAppPrivateKey(pem: string): Promise<CryptoKey> {
  const der = pemToPkcs8Der(pem);
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new GitHubAuthError("GitHub App private key could not be imported as an RSA signing key");
  }
}

// ---------------------------------------------------------------------------------------------------------------
// JWT
// ---------------------------------------------------------------------------------------------------------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function jsonToBase64Url(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

export interface AppJwtClaims {
  iat: number;
  exp: number;
  iss: string;
}

export interface CreateAppJwtOptions {
  appId: string | number;
  /** PEM string or an already-imported RS256 signing key. */
  privateKey: string | CryptoKey;
  now?: Clock;
}

/** Builds the GitHub App JWT claims for a given instant (milliseconds since epoch). */
export function appJwtClaims(appId: string | number, nowMs: number): AppJwtClaims {
  const nowSeconds = Math.floor(nowMs / 1000);
  return {
    iat: nowSeconds - APP_JWT_BACKDATE_SECONDS,
    exp: nowSeconds + APP_JWT_TTL_SECONDS,
    iss: String(appId),
  };
}

/** Signs an RS256 GitHub App JWT. */
export async function createAppJwt(options: CreateAppJwtOptions): Promise<string> {
  const appId = String(options.appId).trim();
  if (appId.length === 0) {
    throw new GitHubAuthError("GitHub App ID is missing");
  }
  const key =
    typeof options.privateKey === "string"
      ? await importGitHubAppPrivateKey(options.privateKey)
      : options.privateKey;
  const now = options.now ?? Date.now;
  const signingInput = `${jsonToBase64Url({ alg: "RS256", typ: "JWT" })}.${jsonToBase64Url(
    appJwtClaims(appId, now()),
  )}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)),
  );
  return `${signingInput}.${bytesToBase64Url(signature)}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Installation tokens
// ---------------------------------------------------------------------------------------------------------------

function githubHeaders(bearer: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${bearer}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": GITHUB_USER_AGENT,
  };
}

function normalizeInstallationId(installationId: InstallationId): string {
  const id = String(installationId).trim();
  if (!/^[1-9][0-9]*$/.test(id)) {
    throw new GitHubAuthError("GitHub installation ID must be a positive integer");
  }
  return id;
}

/** Removes anything resembling a credential from text that may end up in an error message. */
function redactSecrets(text: string): string {
  return text
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*/g, "[REDACTED]")
    .replace(/-----BEGIN[\s\S]*?(?:-----END[^-]*-----|$)/g, "[REDACTED]");
}

async function describeFailure(response: Response): Promise<string> {
  let detail = "";
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === "string") {
      detail = redactSecrets(body.message).slice(0, 200);
    }
  } catch {
    // Body is not JSON; the status is enough.
  }
  return detail ? `: ${detail}` : "";
}

export interface ExchangeInstallationTokenOptions {
  appJwt: string;
  installationId: InstallationId;
  fetch?: FetchLike;
  apiBaseUrl?: string;
}

/** Exchanges an App JWT for an installation access token (`POST /app/installations/{id}/access_tokens`). */
export async function exchangeInstallationToken(
  options: ExchangeInstallationTokenOptions,
): Promise<InstallationToken> {
  const id = normalizeInstallationId(options.installationId);
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const baseUrl = (options.apiBaseUrl ?? GITHUB_API_BASE_URL).replace(/\/+$/, "");

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl}/app/installations/${id}/access_tokens`, {
      method: "POST",
      headers: githubHeaders(options.appJwt),
    });
  } catch {
    throw new GitHubAuthError(`Network error requesting a token for GitHub installation ${id}`, 0);
  }

  if (!response.ok) {
    throw new GitHubAuthError(
      `GitHub rejected the installation token request for installation ${id} (HTTP ${response.status})${await describeFailure(response)}`,
      response.status,
    );
  }

  let body: {
    token?: unknown;
    expires_at?: unknown;
    permissions?: unknown;
    repository_selection?: unknown;
  };
  try {
    body = (await response.json()) as typeof body;
  } catch {
    throw new GitHubAuthError(`GitHub returned a non-JSON installation token response for installation ${id}`);
  }

  const expiresAt = typeof body.expires_at === "string" ? Date.parse(body.expires_at) : Number.NaN;
  if (typeof body.token !== "string" || body.token.length === 0 || !Number.isFinite(expiresAt)) {
    throw new GitHubAuthError(`GitHub returned a malformed installation token response for installation ${id}`);
  }

  const token: InstallationToken = { token: body.token, expiresAt };
  if (body.permissions && typeof body.permissions === "object") {
    token.permissions = body.permissions as Record<string, string>;
  }
  if (typeof body.repository_selection === "string") {
    token.repositorySelection = body.repository_selection;
  }
  return token;
}

export interface GitHubAppAuthOptions {
  appId: string | number;
  /** PEM private key (PKCS#8 or PKCS#1; real newlines or literal `\n` escapes). */
  privateKey: string;
  fetch?: FetchLike;
  now?: Clock;
  apiBaseUrl?: string;
  /** Refresh tokens this many ms before they expire. Defaults to 5 minutes. */
  refreshBufferMs?: number;
  /** Wait this long on a refresh another caller started. Defaults to 5 seconds. */
  joinMs?: number;
}

/**
 * GitHub App authenticator with a per-instance (per-isolate when shared) installation token cache.
 *
 * Typical 401 flow: call {@link GitHubAppAuth.invalidate} and retry once with a fresh token, or use
 * {@link GitHubAppAuth.withInstallationToken}, which does exactly that.
 */
export class GitHubAppAuth {
  readonly appId: string;
  readonly #privateKeyPem: string;
  readonly #fetch: FetchLike | undefined;
  readonly #now: Clock;
  readonly #apiBaseUrl: string | undefined;
  readonly #refreshBufferMs: number;
  readonly #joinMs: number;
  #signingKey: Promise<CryptoKey> | undefined;
  readonly #cache = new Map<string, InstallationToken>();
  readonly #inflight = new Map<string, Promise<InstallationToken>>();

  constructor(options: GitHubAppAuthOptions) {
    const appId = String(options.appId).trim();
    if (appId.length === 0) {
      throw new GitHubAuthError("GitHub App ID is missing");
    }
    if (!options.privateKey || options.privateKey.trim().length === 0) {
      throw new GitHubAuthError("GitHub App private key is missing");
    }
    this.appId = appId;
    this.#privateKeyPem = options.privateKey;
    this.#fetch = options.fetch;
    this.#now = options.now ?? Date.now;
    this.#apiBaseUrl = options.apiBaseUrl;
    this.#refreshBufferMs = options.refreshBufferMs ?? INSTALLATION_TOKEN_REFRESH_BUFFER_MS;
    this.#joinMs = options.joinMs ?? INSTALLATION_TOKEN_JOIN_MS;
  }

  #key(): Promise<CryptoKey> {
    if (!this.#signingKey) {
      const pending = importGitHubAppPrivateKey(this.#privateKeyPem);
      this.#signingKey = pending;
      pending.catch(() => {
        if (this.#signingKey === pending) this.#signingKey = undefined;
      });
    }
    return this.#signingKey;
  }

  /** Signs a fresh App JWT (valid ~10 minutes). */
  async createAppJwt(): Promise<string> {
    return createAppJwt({ appId: this.appId, privateKey: await this.#key(), now: this.#now });
  }

  #isFresh(token: InstallationToken): boolean {
    return token.expiresAt - this.#refreshBufferMs > this.#now();
  }

  /** Returns a cached installation token, or fetches a new one when missing or within the refresh buffer. */
  async getInstallationToken(installationId: InstallationId): Promise<InstallationToken> {
    const id = normalizeInstallationId(installationId);
    const cached = this.#cache.get(id);
    if (cached && this.#isFresh(cached)) {
      return cached;
    }
    const existing = this.#inflight.get(id);
    if (existing) {
      // The instance is shared by the isolate: the refresh may belong to a Worker invocation that was killed since, and
      // then it never settles. Waiting on it without a limit would hang every later caller.
      const joined = await new Promise<InstallationToken | null>((resolve, reject) => {
        const timer = setTimeout(() => resolve(null), this.#joinMs);
        existing.then(resolve, reject).finally(() => clearTimeout(timer));
      });
      if (joined) return joined;
      if (this.#inflight.get(id) === existing) this.#inflight.delete(id);
      return this.getInstallationToken(id);
    }

    const refresh = (async () => {
      const appJwt = await this.createAppJwt();
      const options: ExchangeInstallationTokenOptions = { appJwt, installationId: id };
      if (this.#fetch) options.fetch = this.#fetch;
      if (this.#apiBaseUrl !== undefined) options.apiBaseUrl = this.#apiBaseUrl;
      return exchangeInstallationToken(options);
    })();
    this.#inflight.set(id, refresh);

    try {
      const token = await refresh;
      // Only publish the result if nobody invalidated this refresh while it was in flight.
      if (this.#inflight.get(id) === refresh) {
        this.#cache.set(id, token);
      }
      return token;
    } finally {
      if (this.#inflight.get(id) === refresh) {
        this.#inflight.delete(id);
      }
    }
  }

  /** Convenience accessor for just the token string. */
  async getInstallationAccessToken(installationId: InstallationId): Promise<string> {
    return (await this.getInstallationToken(installationId)).token;
  }

  /** Drops the cached (and any in-flight) token for an installation, e.g. after GitHub answered 401. */
  invalidate(installationId: InstallationId): void {
    const id = normalizeInstallationId(installationId);
    this.#cache.delete(id);
    this.#inflight.delete(id);
  }

  /** Drops every cached installation token. */
  clear(): void {
    this.#cache.clear();
    this.#inflight.clear();
  }

  /**
   * Runs `request` with an installation token; if it returns HTTP 401, invalidates the token and retries once
   * with a fresh one.
   */
  async withInstallationToken(
    installationId: InstallationId,
    request: (token: string) => Promise<Response>,
  ): Promise<Response> {
    const first = await request(await this.getInstallationAccessToken(installationId));
    if (first.status !== 401) {
      return first;
    }
    this.invalidate(installationId);
    return request(await this.getInstallationAccessToken(installationId));
  }
}

export interface GitHubAppEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
}

let sharedAuth: { appId: string; privateKey: string; auth: GitHubAppAuth } | undefined;

/**
 * Returns an isolate-wide {@link GitHubAppAuth} for the Worker env, so installation tokens are cached across
 * requests handled by the same isolate. A new instance is created if the App ID or key changes.
 */
export function getGitHubAppAuth(
  env: GitHubAppEnv,
  options: Omit<GitHubAppAuthOptions, "appId" | "privateKey"> = {},
): GitHubAppAuth {
  const appId = env.GITHUB_APP_ID?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY;
  if (!appId) {
    throw new GitHubAuthError("GITHUB_APP_ID is not configured");
  }
  if (!privateKey || privateKey.trim().length === 0) {
    throw new GitHubAuthError("GITHUB_APP_PRIVATE_KEY is not configured");
  }
  if (sharedAuth && sharedAuth.appId === appId && sharedAuth.privateKey === privateKey) {
    return sharedAuth.auth;
  }
  const auth = new GitHubAppAuth({ ...options, appId, privateKey });
  sharedAuth = { appId, privateKey, auth };
  return auth;
}
