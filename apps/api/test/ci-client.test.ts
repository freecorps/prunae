import { expect, it } from "vitest";
import { GitHubClient, JOB_LOG_TAIL_BYTES } from "../src/github/client.ts";

it("does not follow untrusted job log redirects", async () => {
  let calls = 0;
  const client = new GitHubClient({ auth: { token: "test" }, fetch: async () => {
    calls++;
    return Response.redirect("https://untrusted.invalid/ci", 302);
  } });
  await expect(client.jobLog("org", "repo", 7)).rejects.toThrow();
  expect(calls).toBe(1);
});

it("keeps the end of a long log, where the failure is, and drops the line it cuts", async () => {
  const lines = Array.from({ length: 40_000 }, (_, i) => `line ${i} — ✓ passed\n`).join("");
  const full = `${lines} FAIL  src/app.test.ts > breaks\n`;
  const bytes = new TextEncoder().encode(full);
  expect(bytes.length).toBeGreaterThan(JOB_LOG_TAIL_BYTES * 1.5);
  // Chunk sizes that never line up with the tail, and one chunk larger than it.
  for (const size of [7_919, 65_536, bytes.length]) {
    const client = new GitHubClient({ auth: { token: "test" }, fetch: async (url) => {
      if (url.includes("api.github.com")) return Response.redirect("https://storage.blob.core.windows.net/job", 302);
      let at = 0;
      return new Response(new ReadableStream({ pull(controller) {
        if (at >= bytes.length) return controller.close();
        controller.enqueue(bytes.slice(at, at += size));
      } }));
    } });
    const log = await client.jobLog("org", "repo", 7);
    expect(full.endsWith(log)).toBe(true);
    expect(log).toMatch(/^line \d+ — ✓ passed\n/);
    const kept = new TextEncoder().encode(log).length;
    expect(kept).toBeLessThanOrEqual(JOB_LOG_TAIL_BYTES);
    expect(kept).toBeGreaterThan(JOB_LOG_TAIL_BYTES - 100);
  }
});

it("downloads the log with options the Workers runtime accepts and refuses a second redirect", async () => {
  let second: Response = new Response("log line");
  const seen: string[] = [];
  const client = new GitHubClient({ auth: { token: "test" }, fetch: async (url, init) => {
    // The real constructor validates the options, as the real fetch would.
    const request = new Request(url, init);
    seen.push(request.url);
    if (url.includes("api.github.com")) return Response.redirect("https://storage.blob.core.windows.net/job", 302);
    expect(request.headers.get("authorization")).toBeNull();
    return second;
  } });
  expect(await client.jobLog("org", "repo", 7)).toBe("log line");
  second = Response.redirect("https://untrusted.invalid/ci", 302);
  await expect(client.jobLog("org", "repo", 7)).rejects.toThrow();
  expect(seen).toHaveLength(4);
});
