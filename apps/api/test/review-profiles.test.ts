import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { renderProfileYaml, resolveReviewProfile } from "@freecorps/prunae-core";
import { emptyConfig, parsePrunaeConfig } from "../src/checks/runner.ts";

const BASE = "http://prunae.test";
const userOf = (shard: string) => ({
  authorization: `Bearer user:heitor|heitor@freecorps.com.br|Heitor|${shard.replace(/^org:/, "")}`,
  "content-type": "application/json",
});

async function call(kind: "query" | "mutation", fn: string, args: unknown, shard: string): Promise<{ status: number; body: any }> {
  const res = await SELF.fetch(`${BASE}/api/${kind}`, { method: "POST", headers: userOf(shard), body: JSON.stringify({ fn, args, shard }) });
  return { status: res.status, body: (await res.json()) as any };
}

async function ok(kind: "query" | "mutation", fn: string, args: unknown, shard: string): Promise<any> {
  const { status, body } = await call(kind, fn, args, shard);
  expect(status, JSON.stringify(body)).toBe(200);
  return body.value;
}

async function repoOn(shard: string, githubRepoId: number) {
  return ok(
    "mutation",
    "repos:upsert",
    { githubRepoId, owner: "acme", name: `app-${githubRepoId}`, defaultBranch: "main", enabled: true, autoReview: true },
    shard,
  ) as Promise<string>;
}

describe("org review defaults", () => {
  it("starts empty with the behaviour-only cost guard", async () => {
    expect(await ok("query", "profiles:getOrgDefaults", {}, "org:profiles-empty")).toEqual({ values: {}, repoFileOverrides: "behavior" });
  });

  it("stores models in model roles (keeping endpoints and chat) and everything else in review defaults", async () => {
    const shard = "org:profiles-org";
    const endpointId = await ok(
      "mutation",
      "endpoints:create",
      { name: "llm", provider: "opendesign", baseUrl: "https://llm.test/v1", secretRef: "", maxConcurrency: 4 },
      shard,
    );
    await ok(
      "mutation",
      "endpoints:setModelRoles",
      {
        roles: [
          { role: "review", endpointId, model: "old-review", reasoning: "high" },
          { role: "chat", endpointId, model: "chat-model", reasoning: "low" },
        ],
      },
      shard,
    );
    expect((await ok("query", "profiles:getOrgDefaults", {}, shard)).values).toEqual({
      "models.review.model": "old-review",
      "models.review.reasoning": "high",
    });

    await ok(
      "mutation",
      "profiles:setOrgDefaults",
      {
        values: { level: "thorough", "models.review.model": "new-review", "models.verify.model": "critic", "paths.ignore": ["docs/**"] },
        repoFileOverrides: "all",
      },
      shard,
    );
    expect(await ok("query", "profiles:getOrgDefaults", {}, shard)).toEqual({
      values: {
        "models.review.model": "new-review",
        "models.verify.model": "critic",
        level: "thorough",
        "paths.ignore": ["docs/**"],
      },
      repoFileOverrides: "all",
    });
    const roles = await ok("query", "endpoints:getModelRoles", {}, shard);
    expect(roles).toEqual([
      { role: "chat", endpointId, model: "chat-model", reasoning: "low" },
      // Reasoning not pinned by the layer: `auto` (the model preset's recommendation for the role).
      { role: "review", endpointId, model: "new-review", reasoning: "auto" },
      { role: "critique", model: "critic", reasoning: "auto" },
    ]);

    // Omitting the guard keeps the stored one.
    await ok("mutation", "profiles:setOrgDefaults", { values: { level: "quiet" } }, shard);
    expect((await ok("query", "profiles:getOrgDefaults", {}, shard)).repoFileOverrides).toBe("all");
  });

  it("rejects invalid settings as a whole", async () => {
    const shard = "org:profiles-invalid";
    const { status, body } = await call("mutation", "profiles:setOrgDefaults", { values: { level: "loud", "comments.max_inline": 3 } }, shard);
    expect(status).not.toBe(200);
    expect(JSON.stringify(body)).toContain("level expected one of quiet, balanced, thorough");
    expect((await ok("query", "profiles:getOrgDefaults", {}, shard)).values).toEqual({});
  });
});

describe("repository review profile", () => {
  it("replaces the layer and mirrors the legacy columns", async () => {
    const shard = "org:profiles-repo";
    const repoId = await repoOn(shard, 9101);
    await ok(
      "mutation",
      "profiles:setRepoProfile",
      { repoId, values: { "models.review.model": "m1", "budget.time_seconds": 120, instructions: "Check SQL.", "comments.nits": "off" } },
      shard,
    );
    let [repo] = await ok("query", "repos:list", {}, shard);
    expect(repo).toMatchObject({
      reviewModel: "m1",
      reviewInstructions: "Check SQL.",
      timeBudgetSeconds: 120,
      reviewProfile: { "models.review.model": "m1", "budget.time_seconds": 120, instructions: "Check SQL.", "comments.nits": "off" },
    });

    // Reset to inherited: the mirrored columns go back to "unset".
    await ok("mutation", "profiles:setRepoProfile", { repoId, values: { "comments.nits": "off" } }, shard);
    [repo] = await ok("query", "repos:list", {}, shard);
    expect(repo.timeBudgetSeconds).toBe(300);
    expect(repo).not.toHaveProperty("reviewModel");
    expect(repo).not.toHaveProperty("reviewInstructions");
    expect(repo.reviewProfile).toEqual({ "comments.nits": "off" });

    const bad = await call("mutation", "profiles:setRepoProfile", { repoId, values: { "budget.time_seconds": 901 } }, shard);
    expect(bad.status).not.toBe(200);
  });

  it("records a budget picked in the repositories table as a repository override", async () => {
    const shard = "org:profiles-budget";
    const repoId = await repoOn(shard, 9102);
    await ok("mutation", "profiles:setRepoProfile", { repoId, values: { level: "quiet" } }, shard);
    await ok("mutation", "repos:updateReviewSettings", { updates: [{ repoId, timeBudgetSeconds: 600 }] }, shard);
    const [repo] = await ok("query", "repos:list", {}, shard);
    expect(repo).toMatchObject({ timeBudgetSeconds: 600, reviewProfile: { level: "quiet", "budget.time_seconds": 600 } });
  });
});

describe(".prunae.yaml review section", () => {
  it("is read next to checks without affecting them, with warnings kept apart", () => {
    const config = parsePrunaeConfig(
      [
        "checks:",
        "  - name: Migrations",
        "    instructions: Reversible only.",
        "review:",
        "  level: quiet",
        "  comments:",
        "    nits: off",
        "    max_inline: many",
        "",
      ].join("\n"),
    );
    expect(config.checks).toHaveLength(1);
    expect(config.warnings).toEqual([]);
    expect(config.error).toBeUndefined();
    expect(config.review.layer).toEqual({ level: "quiet", "comments.nits": "off" });
    expect(config.review.warnings).toEqual([".prunae.yaml review.comments.max_inline expected an integer from 0 to 50; using the lower layer"]);
    expect(emptyConfig().review).toEqual({ layer: {}, warnings: [] });
  });

  it("turns a malformed file into a review warning instead of failing", () => {
    const broken = parsePrunaeConfig("review:\n  level: [quiet\n");
    expect(broken.error).toMatch(/^\.prunae\.yaml: unterminated flow sequence/);
    expect(broken.review.layer).toEqual({});
    expect(broken.review.warnings).toEqual([`${broken.error}; review settings from .prunae.yaml are ignored`]);
    expect(parsePrunaeConfig("- a\n").review.warnings[0]).toContain("the top level must be a mapping");
    expect(parsePrunaeConfig("review: quiet\n").review.warnings).toEqual([".prunae.yaml review: must be a mapping; ignored"]);
  });

  it("round-trips the dashboard's Copy as .prunae.yaml export", () => {
    const profile = resolveReviewProfile({
      repoFileOverrides: "all",
      org: { "models.review.model": "@cf/openai/gpt-oss-120b", "models.review.reasoning": "low", "paths.ignore": ["docs/**", "a b/*.md"] },
      repo: { level: "thorough", "comments.nits": "off", instructions: 'Line one: "quoted" # not a comment\n\n  indented line' },
    });
    const yaml = renderProfileYaml(profile.values, { repoFileOverrides: "all", header: "acme/app effective review profile" });
    const read = parsePrunaeConfig(yaml);
    expect(read.error).toBeUndefined();
    expect(read.review.warnings).toEqual([]);
    const again = resolveReviewProfile({ repoFileOverrides: "all", file: read.review.layer });
    expect(again.values).toEqual(profile.values);
  });
});
