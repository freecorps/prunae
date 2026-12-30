import { chunkDiffFiles, parseUnifiedDiff, renderReviewPart } from "@freecorps/prunae-core";
import { describe, expect, it } from "vitest";
import { redactSecrets as redactGitHub } from "../src/github/client.ts";
import { redactSecrets as redactLlm } from "../src/llm/errors.ts";
import { putJson, redactText } from "../src/review/trace.ts";

/** What `putJson` stores, and the model is later sent. */
async function stored(value: Record<string, unknown>): Promise<Record<string, unknown>> {
  let body = "";
  await putJson({ put: async (_: string, text: string) => void (body = text) } as unknown as R2Bucket, "k", value);
  return JSON.parse(body) as Record<string, unknown>;
}

const added = (path: string, lines: string[]) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n`;
const render = (...files: string[]) => renderReviewPart(chunkDiffFiles(parseUnifiedDiff(files.join("")))[0]!);

describe("the stored input of a review part", () => {
  it("keeps every file after code that mentions a key mark (PR #138)", async () => {
    const diff = render(
      added("src/snippet.ts", ["const begins = /-----BEGIN [A-Z0-9 ]+-----/.test(line);", 'text.replace(/-----BEGIN.*?(?:-----END[^-]*-----|$)/g, "");', "open = begins;"]),
      added("src/total.ts", ["export const total = 1;"]),
      added("src/zone.ts", ["export const zone = 2;"]),
    );
    expect((await stored({ diff })).diff).toBe(diff);
  });

  it("still hides a real key, line by line", async () => {
    const body = Array.from({ length: 5 }, (_, i) => `MIIEpAIBAAKCAQEA9keybody${i}`.padEnd(64, "xY7"));
    const key = [`-----BEGIN ${"PRIVATE KEY"}-----`, ...body, "keybodyEnd4=="];
    for (const lines of [key, [...key, `-----END ${"PRIVATE KEY"}-----`]]) {
      const diff = render(added("deploy/key.txt", lines), added("src/total.ts", ["export const total = 1;"]));
      const out = (await stored({ diff })).diff as string;
      expect(out).not.toMatch(/keybody|MII/);
      expect(out).toContain("export const total = 1;");
      expect(out.split("\n")).toHaveLength(diff.split("\n").length);
    }
  });
});

describe("credentials named in text", () => {
  const hex = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b";
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dBjftJeZ4CVPmB92K27uhbUJU1p1r"].join(".");

  it.each([
    ["an installation token", ["ghs", "R8vKq2LmZ9xT4bWn7YcH3jDf6GpS1aEu5NkV"].join("_")],
    ["opaque hex", hex],
    ["a short hex run", "abcdefab1234"],
    ["a UUID", "550e8400-e29b-41d4-a716-446655440000"],
    ["a JWT", jwt],
    ["base64 with padding", "c3VwZXItc2VjcmV0LXZhbHVl/9+xQ=="],
    ["base64 without digits", "dXNlcjpwYXNz"],
    ["a long run of letters", "qwhzkfjrtmxnbvclpdgsy"],
  ])("masks %s after token and Bearer", (_, value) => {
    for (const text of [`Authorization: token ${value}`, `authorization: Bearer ${value}`, `+  // Token ${value} leaked`]) expect(redactText(text)).not.toContain(value.slice(0, 12));
    expect(redactLlm(`bad key Bearer ${value}`)).toBe("bad key Bearer [redacted]");
    expect(redactGitHub(`bad token ${value}`)).toBe("bad token [REDACTED]");
  });

  it.each([
    "The token validation is skipped when the header is empty",
    "Compares the token expiration with seconds, not the token expiresAt field.",
    "The token authorization/session-cookie check in src/auth/token.ts",
    "O token precisa de permissão",
    "Reject a Bearer token, or a Bearer authentication header.",
    "const bearer = emberBearer(request);",
    "The Bearer is the session token.\n+  validateSession(request);",
  ])("leaves prose and code alone: %s", (text) => {
    expect(redactText(text)).toBe(text);
  });

  it("never joins two lines", () => {
    const lines = ['+  "token": "', "+  Bearer", "+  a1b2c3d4e5f6a7b8c9d0", "+  token", '+  9f86d081884c7d65"'];
    expect(redactText(lines.join("\n")).split("\n")).toHaveLength(lines.length);
    expect(redactText('{"token":"short","api_key": "k-1"}')).toBe('{"token":"[redacted]","api_key": "[redacted]"}');
  });
});
