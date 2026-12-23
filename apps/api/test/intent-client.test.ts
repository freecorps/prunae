import { expect, it } from "vitest";
import { GitHubAuthError } from "../src/github/auth.ts";
import { GitHubApiError, GitHubClient, isTransientGitHubError } from "../src/github/client.ts";

it("fetches only same-repository closing issues for the reviewed head", async () => {
  const paths: string[] = [];
  const client = new GitHubClient({ auth: { token: "test" }, fetch: async url => {
    paths.push(new URL(url).pathname);
    if (url.endsWith("/graphql")) return Response.json({ data: { repository: { pullRequest: {
      state: "OPEN", headRefOid: "abc", closingIssuesReferences: { nodes: [
        { number: 1, repository: { nameWithOwner: "another/repo" } },
        { number: 2, repository: { nameWithOwner: "org/repo" } },
      ] },
    } } } });
    return Response.json({ number: 2, updated_at: "v1", body: "text", repository_url: "https://api.github.com/repos/org/repo" });
  } });
  expect(await client.linkedIssues("org", "repo", 5, "old")).toBeNull();
  expect(await client.linkedIssues("org", "repo", 5, "abc")).toEqual([{ number: 2, version: "v1", body: "text" }]);
  expect(paths).toEqual(["/graphql", "/graphql", "/repos/org/repo/issues/2"]);
});

it("tells a PR closed at the reviewed head from one that moved on", async () => {
  const client = new GitHubClient({ auth: { token: "test" }, fetch: async () => Response.json({ data: { repository: { pullRequest: {
    state: "MERGED", headRefOid: "abc", closingIssuesReferences: { nodes: [] },
  } } } }) });
  expect(await client.linkedIssues("org", "repo", 5, "abc")).toBe("closed");
  expect(await client.linkedIssues("org", "repo", 5, "old")).toBeNull();
});

it("treats only overload, rate limits and network failures as transient", async () => {
  const failure = (respond: () => Response) => new GitHubClient({ auth: { token: "test" }, maxRetries: 0, fetch: async () => respond() })
    .linkedIssues("org", "repo", 5, "abc").catch((error: unknown) => error);
  const status = (code: number, headers = {}) => () => Response.json({ message: "no" }, { status: code, headers });
  for (const respond of [status(502), status(429), status(403, { "x-ratelimit-remaining": "0" }), () => { throw new TypeError("offline"); }]) {
    expect(isTransientGitHubError(await failure(respond))).toBe(true);
  }
  for (const respond of [status(401), status(403), status(404), status(410),
    () => Response.json({ errors: [{ type: "FORBIDDEN", message: "no" }] }), () => Response.json({ data: { repository: null } })]) {
    const error = await failure(respond);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(isTransientGitHubError(error)).toBe(false);
  }
  for (const code of [0, 429, 503]) expect(isTransientGitHubError(new GitHubAuthError("token", code))).toBe(true);
  for (const code of [undefined, 401, 403, 404]) expect(isTransientGitHubError(new GitHubAuthError("token", code))).toBe(false);
  expect(isTransientGitHubError(new Error("denied"))).toBe(false);
});
