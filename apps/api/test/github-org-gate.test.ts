import { describe, expect, it } from "vitest";
import {
  evaluateUserAdmission,
  fetchGitHubUserInfoWithOrgs,
  fetchVerifiedGitHubOrgs,
  parseCsvList,
  type FetchLike,
} from "../src/auth/githubOrgGate.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHub org sign-up gate", () => {
  it("parses comma-separated lists into unique lowercased entries", () => {
    expect(parseCsvList(" FreeCorps , acme, freecorps, ")).toEqual(["freecorps", "acme"]);
    expect(parseCsvList("")).toEqual([]);
    expect(parseCsvList(undefined)).toEqual([]);
  });

  it("allows open sign-up when no guard is configured (self-hosted default)", () => {
    const open = { disableSignup: false, allowedEmails: [], allowedGithubOrgs: [] };
    expect(
      evaluateUserAdmission(open, { action: "create-user", method: "email-password", email: "anyone@example.com" }),
    ).toEqual({ allowed: true });
    expect(
      evaluateUserAdmission(open, { action: "create-user", method: "oauth", providerId: "github", email: "dev@x.dev" }),
    ).toEqual({ allowed: true });
  });

  it("allows GitHub members of freecorps while blocking outsiders and email sign-ups", () => {
    const policy = { disableSignup: true, allowedEmails: [], allowedGithubOrgs: ["freecorps"] };

    expect(
      evaluateUserAdmission(policy, {
        action: "create-user",
        method: "oauth",
        providerId: "github",
        email: "teammate@gmail.com",
        verifiedGithubOrgs: ["FreeCorps", "other-org"],
      }),
    ).toEqual({ allowed: true });

    expect(
      evaluateUserAdmission(policy, {
        action: "create-user",
        method: "oauth",
        providerId: "github",
        email: "stranger@gmail.com",
        verifiedGithubOrgs: ["random-org"],
      }),
    ).toMatchObject({ allowed: false, error: "signup_restricted" });

    expect(
      evaluateUserAdmission(policy, {
        action: "create-user",
        method: "email-password",
        email: "stranger@gmail.com",
      }),
    ).toMatchObject({ allowed: false, error: "signup_disabled" });

    // Returning users can always sign in.
    expect(
      evaluateUserAdmission(policy, {
        action: "sign-in",
        method: "oauth",
        providerId: "github",
        email: "existing@freecorps.dev",
        verifiedGithubOrgs: [],
      }),
    ).toEqual({ allowed: true });
  });

  it("checks /user/orgs and falls back to /user/memberships/orgs/{org} for active memberships only", async () => {
    const calls: string[] = [];
    const fakeFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push(url);
      if (url.endsWith("/user/orgs?per_page=100")) return jsonResponse([{ login: "PublicOrg" }]);
      if (url.endsWith("/user/memberships/orgs/freecorps")) return jsonResponse({ state: "active" });
      if (url.endsWith("/user/memberships/orgs/invited-only")) return jsonResponse({ state: "pending" });
      return jsonResponse({ message: "Not Found" }, 404);
    };

    const orgs = await fetchVerifiedGitHubOrgs("gho_test", ["freecorps", "invited-only"], fakeFetch, "https://api.github.test");
    expect(orgs).toEqual(["publicorg", "freecorps"]);
    expect(calls).toContain("https://api.github.test/user/memberships/orgs/freecorps");
    expect(calls).toContain("https://api.github.test/user/memberships/orgs/invited-only");
  });

  it("loads GitHub user profile, primary verified email, and verified orgs together", async () => {
    const fakeFetch: FetchLike = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/user")) {
        return jsonResponse({ id: 42, login: "teammate", name: "Team Mate", email: null, avatar_url: "https://img/a.png" });
      }
      if (url.endsWith("/user/emails")) {
        return jsonResponse([
          { email: "secondary@example.com", primary: false, verified: true },
          { email: "teammate@freecorps.dev", primary: true, verified: true },
        ]);
      }
      if (url.endsWith("/user/orgs?per_page=100")) {
        return jsonResponse([{ login: "freecorps" }]);
      }
      return jsonResponse({}, 404);
    };

    const info = await fetchGitHubUserInfoWithOrgs("gho_test", ["freecorps"], fakeFetch, "https://api.github.test");
    expect(info).toEqual({
      user: {
        name: "Team Mate",
        email: "teammate@freecorps.dev",
        image: "https://img/a.png",
        emailVerified: true,
      },
      data: {
        id: 42,
        login: "teammate",
        name: "Team Mate",
        email: "teammate@freecorps.dev",
        avatar_url: "https://img/a.png",
        _verifiedGithubOrgs: ["freecorps"],
      },
    });
  });
});
