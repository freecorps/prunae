import type { RuleInput, RuleRow } from "@/lib/use-rules-data";

const DAY = 24 * 60 * 60 * 1000;

/** Applies form input to a rule: trims text and drops cleared optional fields (never stores empty strings). */
export function applyRuleInput(rule: RuleRow, input: RuleInput): RuleRow {
  const { rationale: _rationale, pathGlob: _pathGlob, ...rest } = rule;
  const rationale = input.rationale?.trim();
  const pathGlob = input.pathGlob?.trim();
  return {
    ...rest,
    rule: input.rule.trim(),
    ...(rationale ? { rationale } : {}),
    ...(pathGlob ? { pathGlob } : {}),
  };
}

/**
 * Preview workspace rules: two proposals waiting for review (one from PR feedback, one from peer recall), four active
 * rules with hit/dismiss history, and one disabled rule.
 */
export function createPreviewRules(now: number): RuleRow[] {
  return [
    {
      id: "rule_p1",
      repoId: "repo_prunae",
      repoFullName: "freecorps/prunae",
      pathGlob: "apps/api/ember/**",
      rule: "Never flag `ctx.db` reads inside Ember queries as N+1: shard SQLite reads are in-process and cheap.",
      rationale: "Dismissed 4 times on #312, #315 and #318 with the same explanation.",
      source: "feedback",
      status: "pending",
      hitCount: 0,
      dismissCount: 0,
      createdAt: now - 2 * 60 * 60 * 1000,
      updatedAt: now - 2 * 60 * 60 * 1000,
      origin: "freecorps/prunae#318",
    },
    {
      id: "rule_p2",
      pathGlob: "**/*.sql",
      rule: "Flag migrations that add a NOT NULL column without a default to an existing table.",
      rationale: "A peer reviewer caught this on ember#88; Prunae missed it.",
      source: "peer-recall",
      status: "pending",
      hitCount: 0,
      dismissCount: 0,
      createdAt: now - 26 * 60 * 60 * 1000,
      updatedAt: now - 26 * 60 * 60 * 1000,
      origin: "freecorps/ember#88",
    },
    {
      id: "rule_a1",
      rule: "Raw API keys, tokens and webhook secrets must never be logged, returned or persisted unredacted.",
      source: "manual",
      status: "active",
      hitCount: 31,
      dismissCount: 1,
      createdAt: now - 40 * DAY,
      updatedAt: now - 40 * DAY,
    },
    {
      id: "rule_a2",
      repoId: "repo_prunae",
      repoFullName: "freecorps/prunae",
      pathGlob: "packages/core/**",
      rule: "packages/core stays runtime-agnostic: flag any `node:*` or Cloudflare-only import.",
      source: "manual",
      status: "active",
      hitCount: 12,
      dismissCount: 0,
      createdAt: now - 33 * DAY,
      updatedAt: now - 20 * DAY,
    },
    {
      id: "rule_a3",
      pathGlob: "apps/web/src/**/*.tsx",
      rule: "Only animate transform and opacity; flag transitions on width, height, margin or `transition: all`.",
      rationale: "Accepted on 9 of 10 web PRs.",
      source: "feedback",
      status: "active",
      hitCount: 9,
      dismissCount: 1,
      createdAt: now - 18 * DAY,
      updatedAt: now - 17 * DAY,
      origin: "freecorps/prunae#201",
    },
    {
      id: "rule_a4",
      pathGlob: "**/*.test.ts",
      rule: "Prefer real workerd/Miniflare tests over mocking Durable Object storage.",
      source: "peer-recall",
      status: "active",
      hitCount: 4,
      dismissCount: 3,
      createdAt: now - 12 * DAY,
      updatedAt: now - 11 * DAY,
      origin: "freecorps/ember#71",
    },
    {
      id: "rule_d1",
      rule: "Suggest splitting functions longer than 80 lines.",
      rationale: "Too noisy: dismissed far more often than kept.",
      source: "feedback",
      status: "disabled",
      hitCount: 3,
      dismissCount: 14,
      createdAt: now - 60 * DAY,
      updatedAt: now - 30 * DAY,
      origin: "freecorps/ember#40",
    },
  ];
}
