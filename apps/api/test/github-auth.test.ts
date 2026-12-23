import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  APP_JWT_BACKDATE_SECONDS,
  APP_JWT_TTL_SECONDS,
  GitHubAppAuth,
  GitHubAuthError,
  createAppJwt,
  exchangeInstallationToken,
  getGitHubAppAuth,
  importGitHubAppPrivateKey,
  normalizePem,
  pemToPkcs8Der,
  type FetchLike,
} from "../src/github/auth.ts";

const APP_ID = "12345";
const NOW_MS = Date.parse("2026-12-16T12:00:00Z");

let publicKey: CryptoKey;
let pkcs8Pem: string;
let pkcs1Pem: string;
let pkcs8Der: Uint8Array;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toPem(label: string, der: Uint8Array): string {
  const lines = toBase64(der).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** Reads one DER TLV at `offset`; returns content bounds and the offset after it. */
function readTlv(der: Uint8Array, offset: number): { tag: number; start: number; end: number } {
  const tag = der[offset]!;
  let length = der[offset + 1]!;
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + der[start + i]!;
    start += count;
  }
  return { tag, start, end: start + length };
}

/** Extracts the inner PKCS#1 RSAPrivateKey from a PKCS#8 PrivateKeyInfo (test-only helper). */
function pkcs8ToPkcs1(der: Uint8Array): Uint8Array {
  const outer = readTlv(der, 0);
  const version = readTlv(der, outer.start);
  const algorithm = readTlv(der, version.end);
  const octet = readTlv(der, algorithm.end);
  expect(octet.tag).toBe(0x04);
  return der.slice(octet.start, octet.end);
}

function base64UrlDecode(input: string): Uint8Array {
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  const binary = atob(base64);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function verifyJwt(jwt: string) {
  const [header, payload, signature] = jwt.split(".");
  expect(header && payload && signature).toBeTruthy();
  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    base64UrlDecode(signature!),
    new TextEncoder().encode(`${header}.${payload}`),
  );
  return {
    valid,
    header: JSON.parse(new TextDecoder().decode(base64UrlDecode(header!))) as Record<string, unknown>,
    payload: JSON.parse(new TextDecoder().decode(base64UrlDecode(payload!))) as Record<string, unknown>,
  };
}

function tokenResponse(token: string, expiresAtMs: number, status = 201): Response {
  return new Response(
    JSON.stringify({
      token,
      expires_at: new Date(expiresAtMs).toISOString(),
      permissions: { pull_requests: "write" },
      repository_selection: "all",
    }),
    { status, headers: { "content-type": "application/json" } },
  );
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  publicKey = pair.publicKey;
  pkcs8Der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  pkcs8Pem = toPem("PRIVATE KEY", pkcs8Der);
  pkcs1Pem = toPem("RSA PRIVATE KEY", pkcs8ToPkcs1(pkcs8Der));
});

describe("PEM parsing", () => {
  it("returns PKCS#8 DER unchanged and wraps PKCS#1 into identical PKCS#8 DER", () => {
    expect(pemToPkcs8Der(pkcs8Pem)).toEqual(pkcs8Der);
    expect(pemToPkcs8Der(pkcs1Pem)).toEqual(pkcs8Der);
  });

  it("accepts literal \\n escapes, CRLF and surrounding quotes", () => {
    const escaped = pkcs1Pem.trim().replace(/\n/g, "\\n");
    expect(pemToPkcs8Der(escaped)).toEqual(pkcs8Der);
    expect(pemToPkcs8Der(`"${escaped}"`)).toEqual(pkcs8Der);
    expect(pemToPkcs8Der(pkcs8Pem.replace(/\n/g, "\r\n"))).toEqual(pkcs8Der);
    expect(normalizePem("a\\r\\nb\\nc")).toBe("a\nb\nc");
  });

  it("imports both formats as RS256 signing keys", async () => {
    for (const pem of [pkcs8Pem, pkcs1Pem]) {
      const key = await importGitHubAppPrivateKey(pem);
      expect(key.type).toBe("private");
      expect(key.usages).toEqual(["sign"]);
    }
  });

  it("rejects malformed keys without echoing key material", async () => {
    const secretish = "-----BEGIN EC PRIVATE KEY-----\nTUlJU0VDUkVU\n-----END EC PRIVATE KEY-----";
    expect(() => pemToPkcs8Der("not a pem")).toThrow(GitHubAuthError);
    expect(() => pemToPkcs8Der(secretish)).toThrow(/Unsupported/);
    try {
      pemToPkcs8Der(secretish);
    } catch (error) {
      expect(String(error)).not.toContain("TUlJU0VDUkVU");
    }
    const garbage = "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----";
    await expect(importGitHubAppPrivateKey(garbage)).rejects.toThrow(GitHubAuthError);
  });
});

describe("App JWT", () => {
  it.each([
    ["PKCS#8", () => pkcs8Pem],
    ["PKCS#1", () => pkcs1Pem],
  ])("signs a verifiable RS256 JWT from a %s key", async (_label, pem) => {
    const jwt = await createAppJwt({ appId: APP_ID, privateKey: pem(), now: () => NOW_MS });
    const { valid, header, payload } = await verifyJwt(jwt);
    expect(valid).toBe(true);
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    const nowSeconds = Math.floor(NOW_MS / 1000);
    expect(payload).toEqual({
      iat: nowSeconds - APP_JWT_BACKDATE_SECONDS,
      exp: nowSeconds + APP_JWT_TTL_SECONDS,
      iss: APP_ID,
    });
    expect(APP_JWT_BACKDATE_SECONDS).toBe(60);
    expect(APP_JWT_TTL_SECONDS).toBe(540);
    expect(jwt).not.toMatch(/[+/=]/);
  });

  it("detects a tampered payload", async () => {
    const jwt = await createAppJwt({ appId: APP_ID, privateKey: pkcs8Pem, now: () => NOW_MS });
    const [h, , s] = jwt.split(".");
    const forged = btoa(JSON.stringify({ iat: 0, exp: 9e9, iss: "999" }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect((await verifyJwt(`${h}.${forged}.${s}`)).valid).toBe(false);
  });
});

describe("installation token exchange", () => {
  it("POSTs to /app/installations/{id}/access_tokens with GitHub headers", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => tokenResponse("ghs_first", NOW_MS + 3600_000));
    const jwt = await createAppJwt({ appId: APP_ID, privateKey: pkcs8Pem, now: () => NOW_MS });
    const token = await exchangeInstallationToken({ appJwt: jwt, installationId: 42, fetch: fetchMock });

    expect(token).toEqual({
      token: "ghs_first",
      expiresAt: NOW_MS + 3600_000,
      permissions: { pull_requests: "write" },
      repositorySelection: "all",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.github.com/app/installations/42/access_tokens");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${jwt}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "prunae",
    });
  });

  it("raises GitHubAuthError with status and without leaking the JWT", async () => {
    const jwt = await createAppJwt({ appId: APP_ID, privateKey: pkcs8Pem, now: () => NOW_MS });
    const fetchMock = vi.fn<FetchLike>(
      async () =>
        new Response(JSON.stringify({ message: `Bad credentials for ${jwt} ghs_leaky123` }), { status: 401 }),
    );
    const error = await exchangeInstallationToken({ appJwt: jwt, installationId: 42, fetch: fetchMock }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(GitHubAuthError);
    expect((error as GitHubAuthError).status).toBe(401);
    expect((error as Error).message).toContain("Bad credentials");
    expect((error as Error).message).not.toContain(jwt);
    expect((error as Error).message).not.toContain("ghs_leaky123");
  });

  it("rejects malformed responses and invalid installation IDs", async () => {
    const fetchMock = vi.fn<FetchLike>(async () => new Response(JSON.stringify({ token: "ghs_x" }), { status: 201 }));
    await expect(exchangeInstallationToken({ appJwt: "jwt", installationId: 42, fetch: fetchMock })).rejects.toThrow(
      /malformed/,
    );
    await expect(exchangeInstallationToken({ appJwt: "jwt", installationId: "../x", fetch: fetchMock })).rejects.toThrow(
      /positive integer/,
    );
  });
});

describe("GitHubAppAuth token cache", () => {
  function setup(firstExpiryOffsetMs = 3600_000) {
    let now = NOW_MS;
    let counter = 0;
    const fetchMock = vi.fn<FetchLike>(async (url) => {
      counter += 1;
      const id = /installations\/(\d+)\//.exec(url)?.[1];
      return tokenResponse(`ghs_${id}_${counter}`, now + firstExpiryOffsetMs);
    });
    const auth = new GitHubAppAuth({
      appId: APP_ID,
      privateKey: pkcs1Pem.trim().replace(/\n/g, "\\n"),
      fetch: fetchMock,
      now: () => now,
    });
    return {
      auth,
      fetchMock,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("caches per installation and signs a valid JWT for the exchange", async () => {
    const { auth, fetchMock } = setup();
    expect(await auth.getInstallationAccessToken(1)).toBe("ghs_1_1");
    expect(await auth.getInstallationAccessToken("1")).toBe("ghs_1_1");
    expect(await auth.getInstallationAccessToken(2)).toBe("ghs_2_2");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const authorization = (fetchMock.mock.calls[0]![1].headers as Record<string, string>).Authorization!;
    const { valid, payload } = await verifyJwt(authorization.replace(/^Bearer /, ""));
    expect(valid).toBe(true);
    expect(payload.iss).toBe(APP_ID);
  });

  it("refreshes within the 5-minute buffer before expiry", async () => {
    const { auth, fetchMock, advance } = setup(60 * 60 * 1000);
    expect(await auth.getInstallationAccessToken(7)).toBe("ghs_7_1");

    advance(54 * 60 * 1000); // 6 minutes of lifetime left: still fresh
    expect(await auth.getInstallationAccessToken(7)).toBe("ghs_7_1");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    advance(60 * 1000 + 1); // just under 5 minutes left: refresh
    expect(await auth.getInstallationAccessToken(7)).toBe("ghs_7_2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent refreshes for the same installation", async () => {
    const { auth, fetchMock } = setup();
    const tokens = await Promise.all([
      auth.getInstallationAccessToken(9),
      auth.getInstallationAccessToken(9),
      auth.getInstallationAccessToken("9"),
    ]);
    expect(tokens).toEqual(["ghs_9_1", "ghs_9_1", "ghs_9_1"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not hang on a refresh whose invocation was killed", async () => {
    let exchanges = 0;
    const fetchMock = vi.fn<FetchLike>(async () =>
      ++exchanges === 1 ? new Promise<Response>(() => undefined) : tokenResponse("ghs_second", NOW_MS + 3600_000),
    );
    const auth = new GitHubAppAuth({ appId: APP_ID, privateKey: pkcs8Pem, fetch: fetchMock, now: () => NOW_MS, joinMs: 30 });
    void auth.getInstallationAccessToken(9);
    expect(await Promise.all([auth.getInstallationAccessToken(9), auth.getInstallationAccessToken(9)])).toEqual(["ghs_second", "ghs_second"]);
    expect(await auth.getInstallationAccessToken(9)).toBe("ghs_second");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("invalidate() evicts the token so the next call fetches a new one", async () => {
    const { auth, fetchMock } = setup();
    expect(await auth.getInstallationAccessToken(3)).toBe("ghs_3_1");
    auth.invalidate(3);
    expect(await auth.getInstallationAccessToken(3)).toBe("ghs_3_2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not cache a refresh that was invalidated while in flight", async () => {
    const { auth, fetchMock } = setup();
    const pending = auth.getInstallationAccessToken(4);
    auth.invalidate(4);
    expect(await pending).toBe("ghs_4_1");
    expect(await auth.getInstallationAccessToken(4)).toBe("ghs_4_2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("withInstallationToken retries once with a fresh token after a 401", async () => {
    const { auth, fetchMock } = setup();
    const seen: string[] = [];
    const response = await auth.withInstallationToken(5, async (token) => {
      seen.push(token);
      return new Response(null, { status: seen.length === 1 ? 401 : 200 });
    });
    expect(response.status).toBe(200);
    expect(seen).toEqual(["ghs_5_1", "ghs_5_2"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not cache failures and does not leak tokens in errors", async () => {
    let fail = true;
    const fetchMock = vi.fn<FetchLike>(async () =>
      fail
        ? new Response(JSON.stringify({ message: "Integration not found" }), { status: 404 })
        : tokenResponse("ghs_ok", NOW_MS + 3600_000),
    );
    const auth = new GitHubAppAuth({ appId: APP_ID, privateKey: pkcs8Pem, fetch: fetchMock, now: () => NOW_MS });
    const error = await auth.getInstallationToken(6).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubAuthError);
    expect((error as GitHubAuthError).status).toBe(404);
    expect((error as Error).message).not.toContain("BEGIN");
    fail = false;
    expect(await auth.getInstallationAccessToken(6)).toBe("ghs_ok");
  });

  it("does not expose the private key through JSON serialization", () => {
    const { auth } = setup();
    expect(JSON.stringify(auth)).not.toContain("PRIVATE KEY");
  });
});

describe("getGitHubAppAuth", () => {
  it("shares one instance per isolate for the same env and validates configuration", () => {
    const env = { GITHUB_APP_ID: APP_ID, GITHUB_APP_PRIVATE_KEY: pkcs8Pem };
    expect(getGitHubAppAuth(env)).toBe(getGitHubAppAuth({ ...env }));
    expect(getGitHubAppAuth({ ...env, GITHUB_APP_ID: "999" })).not.toBe(getGitHubAppAuth(env));
    expect(() => getGitHubAppAuth({ GITHUB_APP_PRIVATE_KEY: pkcs8Pem })).toThrow(/GITHUB_APP_ID/);
    expect(() => getGitHubAppAuth({ GITHUB_APP_ID: APP_ID })).toThrow(/GITHUB_APP_PRIVATE_KEY/);
  });
});
