/**
 * Verifies GitHub's `X-Hub-Signature-256` header using WebCrypto HMAC-SHA256 in constant time.
 */
export async function verifyGitHubSignature(
  secret: string,
  payload: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!secret || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }

  const providedHex = signatureHeader.slice("sha256=".length).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) {
    return false;
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));

  const provided = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    provided[i] = Number.parseInt(providedHex.slice(i * 2, i * 2 + 2), 16);
  }

  let diff = 0;
  for (let i = 0; i < 32; i += 1) {
    diff |= digest[i]! ^ provided[i]!;
  }
  return diff === 0;
}

/** Helper used in tests and tooling to sign a webhook payload the same way GitHub does. */
export async function signGitHubPayload(secret: string, payload: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return `sha256=${hex}`;
}
