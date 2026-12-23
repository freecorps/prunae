import { expect, it } from "vitest";
import { GitHubClient } from "../src/github/client.ts";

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
