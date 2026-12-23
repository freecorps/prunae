import { expect, it } from "vitest";
import { GitHubClient } from "../src/github/client.ts";

it("does not follow untrusted job log redirects", async () => {
  let calls = 0;
  const client = new GitHubClient({ auth: { token: "test" }, fetch: async () => {
    calls++;
    return Response.redirect("https://untrusted.invalid/ci", 302);
  } });
  await expect(client.jobLog("org", "repo", 7)).rejects.toThrow();
  expect(calls).toBe(1);
});

it("bounds log bytes and retains only the last 64 KiB inspected", async () => {
  const client = new GitHubClient({ auth: { token: "test" }, fetch: async (url) => {
    if (url.includes("api.github.com")) return Response.redirect("https://storage.blob.core.windows.net/job", 302);
    return new Response("a".repeat(512 * 1024) + "outside-limit");
  } });
  const log = await client.jobLog("org", "repo", 7);
  expect(log).toBe("a".repeat(64 * 1024));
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
