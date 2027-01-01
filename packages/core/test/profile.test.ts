import { describe, expect, it } from "vitest";
import {
  COST_SETTING_KEYS,
  REVIEW_LEVELS,
  REVIEW_SETTINGS,
  SETTING_GROUPS,
  SETTING_KEYS,
  fileLayerFromYaml,
  fileMayOverride,
  formatProfileLine,
  formatSettingValue,
  legacyRepoColumns,
  orgLayerFromSettings,
  partitionForPublishing,
  presetValues,
  renderProfileYaml,
  repoLayerFromRow,
  resolveReviewProfile,
  reviveReviewProfile,
  sanitizeLayer,
  splitOrgLayer,
  validateLayerInput,
  type ModelRoleSetting,
} from "../src/index.ts";

describe("review settings descriptor", () => {
  it("has unique keys in known groups, and every default and preset passes its own validation", () => {
    expect(new Set(SETTING_KEYS).size).toBe(SETTING_KEYS.length);
    const groups = new Set<string>(SETTING_GROUPS.map((g) => g.id));
    for (const field of REVIEW_SETTINGS) {
      expect(groups.has(field.group)).toBe(true);
      const candidates = [
        ...("default" in field ? [field.default] : []),
        ...("presets" in field ? Object.values(field.presets) : []),
      ];
      for (const value of candidates) {
        const { layer, warnings } = sanitizeLayer({ [field.key]: value }, "t");
        expect(warnings, `${field.key}=${JSON.stringify(value)}`).toEqual([]);
        // Empty values (no globs, no instructions) read as "inherit".
        if (!(Array.isArray(value) && value.length === 0) && value !== "") expect(layer).toHaveProperty([field.key]);
      }
    }
  });

  it("gives every non-text setting a default, so an override always starts from a concrete value", () => {
    for (const field of REVIEW_SETTINGS) {
      if (field.kind.type !== "text") expect("default" in field, field.key).toBe(true);
    }
  });

  it("keeps presets off cost keys, so `level` in .prunae.yaml never changes spend", () => {
    for (const level of REVIEW_LEVELS) {
      const preset = presetValues(level);
      const balanced = presetValues("balanced");
      for (const key of COST_SETTING_KEYS) expect(preset[key]).toEqual(balanced[key]);
    }
    expect(COST_SETTING_KEYS).toEqual([
      "models.review.model",
      "models.review.reasoning",
      "models.verify.model",
      "models.verify.reasoning",
      "models.mechanical.model",
      "budget.time_seconds",
      "generation.samples",
    ]);
  });

  it("guards cost keys from the file layer only under `behavior`", () => {
    expect(fileMayOverride("ci.enabled", "all")).toBe(false);
    expect(fileMayOverride("regression.enabled", "all")).toBe(false);
    expect(fileMayOverride("repeats.enabled", "all")).toBe(false);
    expect(fileMayOverride("local.enabled", "all")).toBe(false);
    expect(fileMayOverride("ci.enabled", "behavior")).toBe(false);
    expect(fileMayOverride("budget.time_seconds", "behavior")).toBe(false);
    expect(fileMayOverride("budget.time_seconds", "all")).toBe(true);
    expect(fileMayOverride("comments.max_inline", "behavior")).toBe(true);
  });
});

describe("generation knobs", () => {
  it("reads concern passes as auto or a validated list, from YAML lists and comma strings", () => {
    expect(sanitizeLayer({ "generation.concern_passes": "auto" }, "t").layer).toEqual({ "generation.concern_passes": "auto" });
    expect(sanitizeLayer({ "generation.concern_passes": ["State", "ui", "state"] }, "t").layer).toEqual({ "generation.concern_passes": ["state", "ui"] });
    expect(sanitizeLayer({ "generation.concern_passes": "logic, edges" }, "t").layer).toEqual({ "generation.concern_passes": ["logic", "edges"] });
    expect(sanitizeLayer({ "generation.concern_passes": ["logic", "auto"] }, "t").warnings).toEqual([
      "t: generation.concern_passes expected auto or a list of logic, state, contracts, edges, ui, claims",
    ]);
    expect(sanitizeLayer({ "generation.concern_passes": ["vibes"] }, "t").warnings).toHaveLength(1);
    const file = fileLayerFromYaml({ generation: { concern_passes: ["state", "contracts"], lookup_rounds: 3, intent_pass: false } });
    expect(file).toEqual({ layer: { "generation.concern_passes": ["state", "contracts"], "generation.lookup_rounds": 3, "generation.intent_pass": false }, warnings: [] });
    expect(formatSettingValue("generation.concern_passes", ["state", "ui"])).toBe("state, ui");
    expect(formatSettingValue("generation.concern_passes", "auto")).toBe("auto");
  });

  it("runs fewer generation calls on quiet and more on thorough; samples are a cost key", () => {
    const quiet = presetValues("quiet");
    const balanced = presetValues("balanced");
    const thorough = presetValues("thorough");
    expect([quiet["generation.lookup_rounds"], balanced["generation.lookup_rounds"], thorough["generation.lookup_rounds"]]).toEqual([1, 1, 2]);
    expect([quiet["generation.intent_pass"], balanced["generation.intent_pass"]]).toEqual([false, true]);
    expect(balanced["generation.concern_passes"]).toBe("auto");
    expect(balanced["generation.samples"]).toBe(1);
    expect(fileMayOverride("generation.samples", "behavior")).toBe(false);
    expect(fileMayOverride("generation.concern_passes", "behavior")).toBe(true);
    expect(formatProfileLine(resolveReviewProfile({ repo: { "generation.concern_passes": ["state"], "generation.samples": 2 } }))).toContain("passes state · 2 samples");
  });
});

describe("presets", () => {
  it("balanced is the field defaults", () => {
    const balanced = presetValues("balanced");
    expect(balanced).toMatchObject({
      level: "balanced",
      "comments.max_inline": 15,
      "comments.min_severity": "medium",
      "comments.nits": "summary",
      "verify.rounds": 2,
      "verify.inline": "confirmed_only",
      "verify.min_confidence": 0.5,
      "passes.system": true,
      "passes.security": true,
      incremental: true,
      "budget.time_seconds": 300,
      "paths.ignore": [],
      "paths.include": [],
      instructions: "",
      // Reasoning follows the model preset's per-role recommendation unless a layer pins it.
      "models.review.reasoning": "auto",
      "models.verify.reasoning": "auto",
    });
    expect(balanced["models.review.model"]).toBeUndefined();
  });

  it("quiet posts less and thorough posts more", () => {
    const quiet = presetValues("quiet");
    const thorough = presetValues("thorough");
    expect(quiet["comments.max_inline"]).toBeLessThan(15);
    expect(thorough["comments.max_inline"]).toBeGreaterThan(15);
    expect(quiet["comments.nits"]).toBe("off");
    expect(thorough["comments.nits"]).toBe("inline");
    expect(quiet["comments.min_severity"]).toBe("high");
    expect(thorough["comments.min_severity"]).toBe("low");
    expect(quiet["verify.min_confidence"]).toBeGreaterThan(thorough["verify.min_confidence"]);
  });

  it("returns fresh arrays", () => {
    const a = presetValues("balanced");
    (a["paths.ignore"] as string[]).push("x");
    expect(presetValues("balanced")["paths.ignore"]).toEqual([]);
  });
});

describe("validation", () => {
  it("normalizes valid values and drops empties as inherit", () => {
    const { layer, warnings } = sanitizeLayer(
      {
        level: " Quiet ",
        "comments.nits": "OFF",
        "comments.max_inline": 0,
        "models.review.model": " gpt-5.2 ",
        "models.verify.model": "",
        "paths.ignore": ["docs/**", " docs/** ", "", "dist/**"],
        instructions: "  Prefer small diffs.\r\n  ",
        "budget.time_seconds": null,
      },
      "t",
    );
    expect(warnings).toEqual([]);
    expect(layer).toEqual({
      level: "quiet",
      "comments.nits": "off",
      "comments.max_inline": 0,
      "models.review.model": "gpt-5.2",
      "paths.ignore": ["docs/**", "dist/**"],
      instructions: "Prefer small diffs.",
    });
  });

  it("reports unknown keys and every invalid value", () => {
    const { layer, errors } = validateLayerInput({
      bogus: 1,
      level: "loud",
      "comments.max_inline": 51,
      "budget.time_seconds": 12.5,
      "verify.min_confidence": 1.2,
      "passes.system": "yes",
      "models.review.model": "gpt 5",
      "paths.ignore": [1],
      "comments.min_severity": "urgent",
    });
    expect(layer).toEqual({});
    expect(errors).toEqual([
      'unknown setting "bogus"',
      "level expected one of quiet, balanced, thorough",
      "comments.max_inline expected an integer from 0 to 50",
      "budget.time_seconds expected an integer from 1 to 900",
      "verify.min_confidence expected a number from 0 to 1",
      "passes.system expected true or false",
      "models.review.model expected a single word up to 200 characters",
      "paths.ignore expected a list of up to 50 globs",
      "comments.min_severity expected one of critical, high, medium, low, info",
    ]);
  });

  it("rejects text over its limit and non-mappings", () => {
    expect(validateLayerInput({ instructions: "x".repeat(4_001) }).errors).toHaveLength(1);
    expect(sanitizeLayer([1, 2], "t").warnings).toEqual(["t: settings must be a mapping"]);
    expect(sanitizeLayer(undefined, "t")).toEqual({ layer: {}, warnings: [] });
  });
});

describe(".prunae.yaml review section", () => {
  it("maps nested keys and shorthands onto the flat layer", () => {
    const { layer, warnings } = fileLayerFromYaml({
      level: "thorough",
      models: { review: { model: "gpt-5.2", reasoning: "auto" }, verify: { model: "gpt-5.2-mini", reasoning: "low" } },
      comments: { max_inline: 8, nits: false },
      verify: { min_confidence: 0.7 },
      passes: { security: false },
      paths: { ignore: "fixtures/**" },
      incremental: false,
      instructions: "Flag every TODO.\n",
    });
    expect(warnings).toEqual([]);
    expect(layer).toEqual({
      level: "thorough",
      "models.review.model": "gpt-5.2",
      "models.review.reasoning": "auto",
      "models.verify.model": "gpt-5.2-mini",
      "models.verify.reasoning": "low",
      "comments.max_inline": 8,
      // YAML 1.1 reads a bare `off` as false.
      "comments.nits": "off",
      "verify.min_confidence": 0.7,
      "passes.security": false,
      "paths.ignore": ["fixtures/**"],
      incremental: false,
      instructions: "Flag every TODO.",
    });
  });

  it("warns about unknown keys, invalid values and duplicate shorthands, keeping the rest", () => {
    const { layer, warnings } = fileLayerFromYaml({
      comments: { max_inline: "lots", colour: "red" },
      models: { review: "a", "review.model": "b" },
      endpoint: "https://evil.example",
      level: "quiet",
    });
    expect(layer).toEqual({ level: "quiet", "models.review.model": "a" });
    expect(warnings).toEqual([
      ".prunae.yaml review.comments.colour: unknown setting; ignored",
      ".prunae.yaml review.models.review.model: models.review.model is already set by review.models.review; the first value is used",
      ".prunae.yaml review.endpoint: unknown setting; ignored",
      ".prunae.yaml review.comments.max_inline expected an integer from 0 to 50; using the lower layer",
    ]);
  });

  it("drops the retired verify.unverified_min_confidence with a pointer to verify.inline", () => {
    const { layer, warnings } = fileLayerFromYaml({
      verify: { unverified_min_confidence: 0.9, rounds: 3, inline: "confirmed_and_likely" },
    });
    expect(layer).toEqual({ "verify.rounds": 3, "verify.inline": "confirmed_and_likely" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^\.prunae\.yaml review\.verify\.unverified_min_confidence: retired: .*verify\.inline; ignored$/);
    // Stored org/repo layers written before the verifier keep loading, silently without the retired key.
    expect(sanitizeLayer({ "verify.unverified_min_confidence": 0.85, "verify.rounds": 1 }, "t")).toEqual({
      layer: { "verify.rounds": 1 },
      warnings: [],
    });
    expect(fileLayerFromYaml({ constructor: 1, toString: "x" }).warnings).toEqual([
      ".prunae.yaml review.constructor: unknown setting; ignored",
      ".prunae.yaml review.toString: unknown setting; ignored",
    ]);
    expect(sanitizeLayer({ constructor: 1 }, "t").warnings).toEqual(['t: unknown setting "constructor"']);
    // A dashboard edit that still sends the retired key is rejected with the reason.
    expect(validateLayerInput({ "verify.unverified_min_confidence": 0.9, "verify.rounds": 1 })).toEqual({
      layer: { "verify.rounds": 1 },
      errors: [expect.stringMatching(/^verify\.unverified_min_confidence: retired: .*verify\.inline$/)],
    });
    expect(fileLayerFromYaml({ verify: { rounds: 5 } }).warnings).toEqual([
      ".prunae.yaml review.verify.rounds expected an integer from 0 to 4; using the lower layer",
    ]);
  });

  it("ignores an absent section and warns about a non-mapping one", () => {
    expect(fileLayerFromYaml(undefined)).toEqual({ layer: {}, warnings: [] });
    expect(fileLayerFromYaml(null)).toEqual({ layer: {}, warnings: [] });
    expect(fileLayerFromYaml("quiet").warnings).toEqual([".prunae.yaml review: must be a mapping; ignored"]);
  });
});

describe("resolveReviewProfile", () => {
  it("is balanced with default provenance when nothing is set", () => {
    const profile = resolveReviewProfile();
    expect(profile.level).toBe("balanced");
    expect(profile.repoFileOverrides).toBe("behavior");
    expect(new Set(Object.values(profile.sources))).toEqual(new Set(["default"]));
    expect(profile.warnings).toEqual([]);
  });

  it("applies precedence default < org < repo < file per key, with provenance", () => {
    const profile = resolveReviewProfile({
      org: { "comments.max_inline": 10, "comments.nits": "off", "verify.min_confidence": 0.6 },
      repo: { "comments.max_inline": 12, "passes.system": false },
      file: { "comments.max_inline": 3 },
    });
    expect(profile.values["comments.max_inline"]).toBe(3);
    expect(profile.sources["comments.max_inline"]).toBe("file");
    expect(profile.values["comments.nits"]).toBe("off");
    expect(profile.sources["comments.nits"]).toBe("org");
    expect(profile.values["passes.system"]).toBe(false);
    expect(profile.sources["passes.system"]).toBe("repo");
    expect(profile.sources["comments.min_severity"]).toBe("default");
  });

  it("picks the preset of the highest layer's level, then layers still override it", () => {
    const profile = resolveReviewProfile({
      org: { level: "thorough", "comments.max_inline": 20 },
      repo: { level: "quiet" },
    });
    expect(profile.level).toBe("quiet");
    expect(profile.sources.level).toBe("repo");
    // The org's explicit value beats the quiet preset.
    expect(profile.values["comments.max_inline"]).toBe(20);
    expect(profile.sources["comments.max_inline"]).toBe("org");
    // Untouched keys follow the quiet preset.
    expect(profile.values["comments.nits"]).toBe("off");
    expect(profile.sources["comments.nits"]).toBe("default");

    const fromFile = resolveReviewProfile({ org: { level: "quiet" }, file: { level: "thorough" } });
    expect(fromFile.level).toBe("thorough");
    expect(fromFile.sources.level).toBe("file");
    expect(fromFile.values["comments.max_inline"]).toBe(30);
  });

  it("ignores cost keys from the file under `behavior` with a warning, and honours them under `all`", () => {
    const file = { "budget.time_seconds": 900, "models.review.model": "expensive", "models.review.reasoning": "high" } as const;
    const guarded = resolveReviewProfile({ repo: { "budget.time_seconds": 120 }, file });
    expect(guarded.values["budget.time_seconds"]).toBe(120);
    expect(guarded.sources["budget.time_seconds"]).toBe("repo");
    expect(guarded.values["models.review.model"]).toBeUndefined();
    expect(guarded.warnings).toHaveLength(3);
    expect(guarded.warnings[0]).toContain("review.budget.time_seconds: ignored");

    const open = resolveReviewProfile({ repoFileOverrides: "all", file });
    expect(open.values["budget.time_seconds"]).toBe(900);
    expect(open.values["models.review.reasoning"]).toBe("high");
    expect(open.sources["models.review.model"]).toBe("file");
    expect(open.warnings).toEqual([]);
  });

  it("appends globs and instructions across layers", () => {
    const profile = resolveReviewProfile({
      org: { "paths.ignore": ["docs/**"], instructions: "Be concise." },
      repo: { "paths.ignore": ["docs/**", "vendor/**"] },
      file: { "paths.ignore": ["fixtures/**"], instructions: "Mind the SQL." },
    });
    expect(profile.values["paths.ignore"]).toEqual(["docs/**", "vendor/**", "fixtures/**"]);
    expect(profile.sources["paths.ignore"]).toBe("file");
    expect(profile.values.instructions).toBe("Be concise.\n\nMind the SQL.");
  });

  it("carries layer warnings and survives a JSON round trip", () => {
    const profile = resolveReviewProfile({ repo: { level: "quiet" }, warnings: ["w1"] });
    expect(profile.warnings).toEqual(["w1"]);
    expect(reviveReviewProfile(JSON.parse(JSON.stringify(profile)))).toEqual(profile);
    expect(reviveReviewProfile({ version: 2 })).toBeNull();
    expect(reviveReviewProfile(null)).toBeNull();
  });

  it("revives merged layers that add up to more than one layer may hold", () => {
    const globs = (name: string, n: number) => Array.from({ length: n }, (_, i) => `${name}${i}/**`);
    const layer = (name: string) => ({ "paths.ignore": globs(name, 50), instructions: name.repeat(4_000) });
    const profile = resolveReviewProfile({ org: layer("a"), repo: layer("b"), file: layer("c") });
    expect(profile.values["paths.ignore"]!.length).toBeGreaterThanOrEqual(150);
    expect(reviveReviewProfile(JSON.parse(JSON.stringify(profile)))).toEqual(profile);
    // One layer keeps its own limit.
    expect(sanitizeLayer({ "paths.ignore": globs("a", 51) }, "org").warnings).toHaveLength(1);
    expect(reviveReviewProfile({ ...profile, values: { ...profile.values, instructions: "x".repeat(20_000) } })?.warnings).toHaveLength(1);
  });

  it("revives a tampered profile safely", () => {
    const revived = reviveReviewProfile({
      version: 1,
      level: "quiet",
      values: { "comments.max_inline": 999, "models.review.model": "m" },
      sources: { "comments.max_inline": "nowhere" },
      repoFileOverrides: "weird",
      warnings: [1, "ok"],
    });
    expect(revived?.values["comments.max_inline"]).toBe(5);
    expect(revived?.values["models.review.model"]).toBe("m");
    expect(revived?.sources["comments.max_inline"]).toBe("default");
    expect(revived?.repoFileOverrides).toBe("behavior");
    // Values that no longer validate are reported, not dropped silently.
    expect(revived?.warnings).toEqual(["ok", "stored profile: comments.max_inline expected an integer from 0 to 50"]);
  });
});

describe("stored layers", () => {
  it("reads legacy repository columns as the repo layer (the untouched 300 s budget inherits)", () => {
    expect(repoLayerFromRow({ timeBudgetSeconds: 300 }).layer).toEqual({});
    expect(
      repoLayerFromRow({ reviewModel: "m1", mechanicalModel: "m2", reviewInstructions: "Do X", timeBudgetSeconds: 600 }).layer,
    ).toEqual({
      "models.review.model": "m1",
      "models.mechanical.model": "m2",
      instructions: "Do X",
      "budget.time_seconds": 600,
    });
  });

  it("lets reviewProfile override legacy columns key by key", () => {
    const { layer, warnings } = repoLayerFromRow({
      reviewModel: "old",
      timeBudgetSeconds: 600,
      reviewProfile: { "models.review.model": "new", "budget.time_seconds": 300, bad: true },
    });
    expect(layer).toEqual({ "models.review.model": "new", "budget.time_seconds": 300 });
    expect(warnings).toEqual(['repository review profile: unknown setting "bad"']);
  });

  it("mirrors a layer onto the legacy columns", () => {
    expect(legacyRepoColumns({})).toEqual({
      reviewModel: undefined,
      mechanicalModel: undefined,
      reviewInstructions: undefined,
      timeBudgetSeconds: 300,
    });
    expect(legacyRepoColumns({ "models.review.model": "m", "budget.time_seconds": 120, instructions: "i" })).toEqual({
      reviewModel: "m",
      mechanicalModel: undefined,
      reviewInstructions: "i",
      timeBudgetSeconds: 120,
    });
  });

  it("reads org model roles and review defaults as the org layer", () => {
    const roles: ModelRoleSetting[] = [
      { role: "review", model: "r", reasoning: "high", endpointId: "e1" },
      { role: "critique", model: "", reasoning: "low" },
      { role: "mechanical", model: "mech", reasoning: "none" },
      { role: "chat", model: "c", reasoning: "medium" },
    ];
    const { layer } = orgLayerFromSettings({
      modelRoles: roles,
      reviewDefaults: { level: "quiet", "models.review.model": "ignored-here" },
    });
    expect(layer).toEqual({
      "models.review.model": "r",
      "models.review.reasoning": "high",
      "models.verify.reasoning": "low",
      "models.mechanical.model": "mech",
      level: "quiet",
    });
    expect(orgLayerFromSettings(null)).toEqual({ layer: {}, warnings: [] });
    // `auto` reasoning on a role is the default, not an org override.
    expect(orgLayerFromSettings({ modelRoles: [{ role: "review", model: "r", reasoning: "auto" }] }).layer).toEqual({
      "models.review.model": "r",
    });
  });

  it("splits an org layer back into model roles (keeping endpoints and chat) and review defaults", () => {
    const roles: ModelRoleSetting[] = [
      { role: "review", model: "r", reasoning: "high", endpointId: "e1" },
      { role: "critique", model: "c", reasoning: "low" },
      { role: "chat", model: "chat", reasoning: "medium", endpointId: "e2" },
    ];
    const split = splitOrgLayer({ level: "thorough", "models.review.model": "r2", "models.mechanical.model": "m" }, roles);
    expect(split.reviewDefaults).toEqual({ level: "thorough" });
    expect(split.modelRoles).toEqual([
      { role: "chat", model: "chat", reasoning: "medium", endpointId: "e2" },
      // Reasoning reset: back to `auto` (the model preset's recommendation for the role).
      { role: "review", endpointId: "e1", model: "r2", reasoning: "auto" },
      { role: "mechanical", model: "m", reasoning: "none" },
    ]);
  });
});

describe("presentation", () => {
  it("formats the diagnostics line", () => {
    expect(formatProfileLine(resolveReviewProfile({ repo: { level: "balanced" } }))).toBe(
      "profile: balanced (repo) · max 15 inline · floor medium · nits summary",
    );
    expect(
      formatProfileLine(
        resolveReviewProfile({
          file: { level: "quiet", incremental: false, "passes.security": false, "paths.ignore": ["a/**"] },
        }),
      ),
    ).toBe("profile: quiet (.prunae.yaml) · max 5 inline · floor high · nits off · security pass off · incremental off · 1 ignored glob");
  });

  it("mentions verifier settings only when they differ from the defaults", () => {
    expect(formatProfileLine(resolveReviewProfile({ repo: { level: "thorough", "verify.rounds": 0 } }))).toContain(
      "likely findings inline · 0 verifier lookup rounds",
    );
    expect(formatProfileLine(resolveReviewProfile({ repo: { "verify.rounds": 1 } }))).toContain("1 verifier lookup round");
  });

  it("formats values for display", () => {
    expect(formatSettingValue("passes.system", false)).toBe("off");
    expect(formatSettingValue("budget.time_seconds", 300)).toBe("300 s");
    expect(formatSettingValue("verify.min_confidence", 0.5)).toBe("0.50");
    expect(formatSettingValue("paths.ignore", [])).toBe("none");
    expect(formatSettingValue("models.review.model", undefined)).toBe("—");
  });

  it("renders the effective review section as YAML, skipping cost keys under `behavior`", () => {
    const profile = resolveReviewProfile({
      org: { "models.review.model": "gpt-5.2", "paths.ignore": ["docs/**"] },
      repo: { "comments.nits": "off", instructions: "Line one.\nLine two: \"quoted\"" },
    });
    const yaml = renderProfileYaml(profile.values, { header: "acme/app" });
    expect(yaml).toBe(
      [
        "# acme/app",
        "# Models, reasoning, the time budget and generation samples are set in the Prunae dashboard (repoFileOverrides: behavior).",
        "review:",
        "  level: balanced",
        "  comments:",
        "    max_inline: 15",
        "    min_severity: medium",
        '    nits: "off"',
        "  verify:",
        "    rounds: 2",
        "    inline: confirmed_only",
        "    min_confidence: 0.5",
        "  gates:",
        "    quote: required",
        "    hedging: true",
        "    rejected_memory: repo",
        "  passes:",
        "    system: true",
        "    security: true",
        "  generation:",
        "    concern_passes: auto",
        "    lookup_rounds: 1",
        "    intent_pass: true",
        "    fix_regression_pass: true",
        "  paths:",
        '    ignore: ["docs/**"]',
        "    include: []",
        "  incremental: true",
        "  instructions: |",
        "    Line one.",
        '    Line two: "quoted"',
        "",
      ].join("\n"),
    );
    const all = renderProfileYaml(profile.values, { repoFileOverrides: "all" });
    expect(all).toContain("  models:\n    review:\n      model: gpt-5.2\n");
    expect(all).toContain("  budget:\n    time_seconds: 300\n");
    expect(all).not.toContain("dashboard");
  });
});

describe("partitionForPublishing inlineEligible", () => {
  it("moves anchored but ineligible groups to overflow without using inline slots", () => {
    const groups = ["a", "low", "b", "c"];
    const out = partitionForPublishing(groups, {
      isAnchored: () => true,
      maxInlineComments: 2,
      inlineEligible: (g) => g !== "low",
    });
    expect(out).toEqual({ inline: ["a", "b"], overflow: ["low", "c"], unanchored: [] });
  });
});
