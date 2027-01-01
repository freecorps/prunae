/**
 * Review profiles: how a review behaves (models, budget, comment volume, verification bars, passes, scope), resolved
 * from layered settings with per-key provenance.
 *
 * ```text
 * field default ─► level preset ─► org defaults ─► repository (dashboard) ─► .prunae.yaml `review:` (PR base)
 *    "default"        "default"         "org"              "repo"                       "file"
 * ```
 *
 * One declarative descriptor ({@link REVIEW_SETTINGS}) drives everything: validation of dashboard input and stored
 * layers, the `.prunae.yaml` `review:` reader, level presets, the merge and its provenance, the dashboard editors, the
 * diagnostics line and the "Copy as .prunae.yaml" export. A new knob is one entry in that list (plus the code that
 * reads `profile.values["<key>"]`).
 *
 * The level is itself a setting: the highest layer that sets `level` picks the preset, then every layer's explicit
 * values override it in precedence order. Invalid values never fail a review: they become warnings and the lower layer
 * wins. Cost keys (models, reasoning, the time budget) are only read from `.prunae.yaml` when the org allows it
 * (`repoFileOverrides: "all"`). Endpoints and credentials are never settings.
 *
 * Pure: no I/O, no runtime-specific imports.
 */
import { SEVERITIES } from "./types.ts";
import { VERIFY_INLINE_MODES } from "./verification.ts";

// ---------------------------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------------------------

export const REVIEW_LEVELS = ["quiet", "balanced", "thorough"] as const;
export type ReviewLevel = (typeof REVIEW_LEVELS)[number];
export const DEFAULT_REVIEW_LEVEL: ReviewLevel = "balanced";

export const REASONING_EFFORTS = ["none", "low", "medium", "high"] as const;
/**
 * A role's reasoning setting. `auto`: the model preset's recommendation for the role (e.g. DeepSeek: no thinking for
 * open-ended review turns, thinking for closed per-finding verification), else the provider default.
 */
export const REASONING_SETTINGS = ["auto", ...REASONING_EFFORTS] as const;
export type ReasoningEffortSetting = (typeof REASONING_SETTINGS)[number];

/** What happens to `low` / `info` findings. */
export const NIT_MODES = ["off", "summary", "inline"] as const;
export type NitMode = (typeof NIT_MODES)[number];

/** Quote gate: drop findings whose quote is not in the file, keep them unanchored, or skip quote checks. */
export const QUOTE_GATE_MODES = ["required", "prefer", "off"] as const;
/** Rejected-finding memory scope. */
export const REJECTED_MEMORY_MODES = ["same_pr", "repo", "off"] as const;
/**
 * Narrow generation passes a review part can run, each with one checklist (see `apps/api/src/review/prompts.ts`):
 * `logic` wrong results on ordinary inputs, `state` ordering / retries / races / cleanup, `contracts` callers and
 * shapes across the change, `edges` empty / limits / parsing / off-by-one, `ui` component state and effects, `claims`
 * docs, comments and tests that contradict the code.
 */
export const CONCERN_PASSES = ["logic", "state", "contracts", "edges", "ui", "claims"] as const;
export type ConcernPass = (typeof CONCERN_PASSES)[number];

/** Which `.prunae.yaml` `review:` keys the org lets a repository change: everything, or behaviour only. */
export const REPO_FILE_OVERRIDES = ["all", "behavior"] as const;
export type RepoFileOverrides = (typeof REPO_FILE_OVERRIDES)[number];
export const DEFAULT_REPO_FILE_OVERRIDES: RepoFileOverrides = "behavior";

/** Where an effective value came from. Level presets count as `default`. */
export const PROFILE_SOURCES = ["default", "org", "repo", "file"] as const;
export type ProfileSource = (typeof PROFILE_SOURCES)[number];
export type ProfileLayerName = Exclude<ProfileSource, "default">;
/** Precedence order, lowest first. */
export const PROFILE_LAYERS: readonly ProfileLayerName[] = ["org", "repo", "file"];

export const PROFILE_SOURCE_LABELS: Readonly<Record<ProfileSource, string>> = {
  default: "default",
  org: "org",
  repo: "repo",
  file: ".prunae.yaml",
};

// ---------------------------------------------------------------------------------------------------------------
// Descriptor
// ---------------------------------------------------------------------------------------------------------------

export type SettingKind =
  | { readonly type: "enum"; readonly options: readonly string[] }
  | { readonly type: "boolean" }
  | { readonly type: "integer"; readonly min: number; readonly max: number; readonly unit?: string }
  /** A number from 0 to 1. */
  | { readonly type: "ratio" }
  /** `token`: one word without whitespace (a model id). */
  | { readonly type: "text"; readonly maxLength: number; readonly multiline?: boolean; readonly token?: boolean }
  | { readonly type: "globs"; readonly maxItems: number; readonly maxLength: number }
  /** `auto`, or a non-empty list picked from `options` (a comma-separated string is accepted too). */
  | { readonly type: "choices"; readonly options: readonly string[] };

export const SETTING_GROUPS = [
  { id: "general", label: "General" },
  { id: "models", label: "Models" },
  { id: "budget", label: "Budget" },
  { id: "comments", label: "Comments" },
  { id: "verify", label: "Verification" },
  { id: "passes", label: "Passes" },
  { id: "generation", label: "Generation" },
  { id: "scope", label: "Scope" },
] as const;
export type SettingGroup = (typeof SETTING_GROUPS)[number]["id"];

export interface SettingField {
  /** Dotted path under `.prunae.yaml` `review:` (also the key of stored layers). */
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly group: SettingGroup;
  readonly kind: SettingKind;
  /** The `balanced` value. Absent: unset unless a layer sets it (the pipeline picks its own fallback). */
  readonly default?: unknown;
  /** Per-level values that differ from `default`. */
  readonly presets?: Partial<Readonly<Record<ReviewLevel, unknown>>>;
  /** Spends money or time: `.prunae.yaml` may only set it under `repoFileOverrides: "all"`. */
  readonly cost?: boolean;
  /** `append`: every layer adds to the lower ones (globs are unioned, text is joined) instead of replacing them. */
  readonly combine?: "append";
  /** Other `.prunae.yaml` paths accepted for this key (shorthands). */
  readonly aliases?: readonly string[];
}

/**
 * Every review setting. Order is display and export order. To add a knob: add an entry here, then read
 * `profile.values["<key>"]` where it takes effect.
 */
export const REVIEW_SETTINGS = [
  {
    key: "level",
    label: "Level",
    description: "Preset for every behaviour knob: quiet posts less, thorough posts more.",
    group: "general",
    kind: { type: "enum", options: REVIEW_LEVELS },
    default: DEFAULT_REVIEW_LEVEL,
  },
  {
    key: "models.review.model",
    label: "Review model",
    description: "Model of the review parts and side passes. Empty: the provider default.",
    group: "models",
    kind: { type: "text", maxLength: 200, token: true },
    cost: true,
    aliases: ["models.review"],
  },
  {
    key: "models.review.reasoning",
    label: "Review reasoning",
    description: "Thinking effort of review turns. auto: the model preset's choice for reviews; none disables thinking.",
    group: "models",
    kind: { type: "enum", options: REASONING_SETTINGS },
    default: "auto",
    cost: true,
  },
  {
    key: "models.verify.model",
    label: "Verify model",
    description: "Model of the verifier that checks every draft finding. Empty: the review model.",
    group: "models",
    kind: { type: "text", maxLength: 200, token: true },
    cost: true,
    aliases: ["models.verify"],
  },
  {
    key: "models.verify.reasoning",
    label: "Verify reasoning",
    description: "Thinking effort of the per-finding verifier. auto: the model preset's choice for verification.",
    group: "models",
    kind: { type: "enum", options: REASONING_SETTINGS },
    default: "auto",
    cost: true,
  },
  {
    key: "models.mechanical.model",
    label: "Mechanical model",
    description: "Model of the non-thinking fallback call. Empty: the review model.",
    group: "models",
    kind: { type: "text", maxLength: 200, token: true },
    cost: true,
    aliases: ["models.mechanical"],
  },
  {
    key: "budget.time_seconds",
    label: "Time budget",
    description: "Seconds of model work per review stage.",
    group: "budget",
    kind: { type: "integer", min: 1, max: 900, unit: "s" },
    default: 300,
    cost: true,
  },
  {
    key: "comments.max_inline",
    label: "Max inline comments",
    description: "Inline comments per review; the rest are listed in the summary.",
    group: "comments",
    kind: { type: "integer", min: 0, max: 50 },
    default: 15,
    presets: { quiet: 5, thorough: 30 },
  },
  {
    key: "comments.min_severity",
    label: "Inline severity floor",
    description: "Findings below this severity are listed in the summary instead of posted inline.",
    group: "comments",
    kind: { type: "enum", options: SEVERITIES },
    default: "medium",
    presets: { quiet: "high", thorough: "low" },
  },
  {
    key: "comments.nits",
    label: "Nits",
    description: "Low and info findings: off drops them, summary lists them, inline posts them like any other.",
    group: "comments",
    kind: { type: "enum", options: NIT_MODES },
    default: "summary",
    presets: { quiet: "off", thorough: "inline" },
  },
  {
    key: "verify.rounds",
    label: "Verifier lookup rounds",
    description: "Rounds of code lookups the verifier may run per finding before it must decide (0: decide from the excerpt).",
    group: "verify",
    kind: { type: "integer", min: 0, max: 4 },
    default: 2,
  },
  {
    key: "verify.inline",
    label: "Inline findings",
    description: "confirmed_only posts findings the verifier confirmed; confirmed_and_likely also posts likely ones (at most medium).",
    group: "verify",
    kind: { type: "enum", options: VERIFY_INLINE_MODES },
    default: "confirmed_only",
    presets: { thorough: "confirmed_and_likely" },
  },
  {
    key: "verify.min_confidence",
    label: "Likely min confidence",
    description: "Reviewer confidence a likely finding needs to be posted (verify.inline: confirmed_and_likely).",
    group: "verify",
    kind: { type: "ratio" },
    default: 0.5,
    presets: { quiet: 0.6, thorough: 0.4 },
  },
  {
    key: "gates.quote",
    label: "Quote gate",
    description:
      "Each finding quotes the code it is about and is re-anchored to it. required: a quote found nowhere in the file drops the finding; prefer: it is kept, marked unanchored; off: no quote checks.",
    group: "verify",
    kind: { type: "enum", options: QUOTE_GATE_MODES },
    default: "required",
  },
  {
    key: "intent.enabled",
    label: "PR intent verification",
    description: "Compare linked issues with the pull request privately. Requires Issues read access.",
    group: "scope",
    kind: { type: "boolean" },
    default: false,
  },
  {
    key: "ci.enabled",
    label: "CI failure analysis",
    description: "Diagnose GitHub Actions failures privately in review details. Requires Actions read access. Dashboard only.",
    group: "scope",
    kind: { type: "boolean" },
    default: false,
  },
  {
    key: "regression.enabled",
    label: "Regression memory",
    description: "Record confirmed post-merge fixes in the Quality Lab and flag pull requests that undo them. Dashboard only.",
    group: "scope",
    kind: { type: "boolean" },
    default: false,
  },
  {
    key: "repeats.enabled",
    label: "Repeated functions",
    description: "Point out functions a pull request adds that the repository already has. A model confirms each one. Dashboard only.",
    group: "scope",
    kind: { type: "boolean" },
    default: false,
  },
  {
    key: "local.enabled",
    label: "Local reviews",
    description: "Let members send uncommitted or unpushed changes for a private review with an access token.",
    group: "scope",
    kind: { type: "boolean" },
    default: false,
  },
  {
    key: "gates.hedging",
    label: "Hedging gate",
    description: "Drop findings that only ask to verify, consider or document something without stating a concrete failure.",
    group: "verify",
    kind: { type: "boolean" },
    default: true,
  },
  {
    key: "gates.rejected_memory",
    label: "Rejected-finding memory",
    description:
      "Drop drafts that repeat a finding a maintainer rejected. same_pr: rejections in this PR only; repo: also near-identical ones from other PRs (never security or data-loss); off.",
    group: "verify",
    kind: { type: "enum", options: REJECTED_MEMORY_MODES },
    default: "repo",
  },
  {
    key: "passes.system",
    label: "Whole-PR pass",
    description: "Cross-file review of the whole pull request (runs with two or more parts).",
    group: "passes",
    kind: { type: "boolean" },
    default: true,
  },
  {
    key: "passes.security",
    label: "Security pass",
    description: "Dedicated security review of the pull request (runs with two or more parts).",
    group: "passes",
    kind: { type: "boolean" },
    default: true,
  },
  {
    key: "generation.concern_passes",
    label: "Concern passes",
    description:
      "Narrow passes per review part (logic, state, contracts, edges, ui, claims). auto picks them from file types and changed code, up to 1 (quiet), 2 (balanced) or 4 (thorough) per part and 3, 6 or 12 per pull request.",
    group: "generation",
    kind: { type: "choices", options: CONCERN_PASSES },
    default: "auto",
  },
  {
    key: "generation.lookup_rounds",
    label: "Lookup rounds",
    description: "Rounds of file lookups a pass may request before it must report.",
    group: "generation",
    kind: { type: "integer", min: 1, max: 4 },
    default: 1,
    presets: { thorough: 2 },
  },
  {
    key: "generation.samples",
    label: "Samples",
    description: "Runs of each pass with the diff in a different order; their drafts are combined before verification.",
    group: "generation",
    kind: { type: "integer", min: 1, max: 3 },
    default: 1,
    cost: true,
  },
  {
    key: "generation.intent_pass",
    label: "Intent pass",
    description: "Checks whether the code does what the PR title and description say. Only this pass sees the description.",
    group: "generation",
    kind: { type: "boolean" },
    default: true,
    presets: { quiet: false },
  },
  {
    key: "generation.fix_regression_pass",
    label: "Fix regression pass",
    description: "On a follow-up round, checks whether the new commits broke something or only partly fixed earlier findings.",
    group: "generation",
    kind: { type: "boolean" },
    default: true,
  },
  {
    key: "paths.ignore",
    label: "Ignored paths",
    description: "Extra globs left out of review, on top of lockfiles, generated and vendored files. Layers add up.",
    group: "scope",
    kind: { type: "globs", maxItems: 50, maxLength: 200 },
    default: [],
    combine: "append",
  },
  {
    key: "paths.include",
    label: "Always reviewed paths",
    description: "Globs kept in review even when a built-in rule would skip them (lockfiles, generated, vendored, bulk data). Ignored paths still win. Layers add up.",
    group: "scope",
    kind: { type: "globs", maxItems: 50, maxLength: 200 },
    default: [],
    combine: "append",
  },
  {
    key: "incremental",
    label: "Incremental follow-ups",
    description: "On a push, review only the commits since the last reviewed head (off: the full PR diff).",
    group: "scope",
    kind: { type: "boolean" },
    default: true,
  },
  {
    key: "instructions",
    label: "Instructions",
    description: "Free text appended to the repository instructions of every part. Layers add up.",
    group: "scope",
    kind: { type: "text", maxLength: 4_000, multiline: true },
    default: "",
    combine: "append",
  },
] as const satisfies readonly SettingField[];

type Fields = (typeof REVIEW_SETTINGS)[number];
export type SettingKey = Fields["key"];
type FieldOf<K extends SettingKey> = Extract<Fields, { key: K }>;
type KindValue<T> = T extends { type: "enum"; options: readonly (infer O)[] }
  ? O
  : T extends { type: "boolean" }
    ? boolean
    : T extends { type: "integer" } | { type: "ratio" }
      ? number
      : T extends { type: "text" }
        ? string
        : T extends { type: "globs" }
          ? readonly string[]
          : T extends { type: "choices"; options: readonly (infer O)[] }
            ? "auto" | readonly O[]
            : never;
export type SettingValue<K extends SettingKey> = KindValue<FieldOf<K>["kind"]>;

/** The effective value of every key (keys without a default may be unset). */
export type ProfileValues = {
  [K in SettingKey]: FieldOf<K> extends { default: unknown } ? SettingValue<K> : SettingValue<K> | undefined;
};

/** One layer's explicit values. Absent keys inherit. */
export type ProfileLayer = { [K in SettingKey]?: SettingValue<K> };

const FIELDS: readonly SettingField[] = REVIEW_SETTINGS;
const BY_KEY = new Map<string, SettingField>(FIELDS.map((f) => [f.key, f]));
const BY_PATH = new Map<string, SettingField>(FIELDS.flatMap((f) => [[f.key, f] as const, ...(f.aliases ?? []).map((a) => [a, f] as const)]));

/**
 * Settings that no longer exist, with what replaced them. Stored layers drop them silently; `.prunae.yaml` reports
 * them once as a warning (never as an unknown setting).
 */
export const RETIRED_SETTINGS: Readonly<Record<string, string>> = {
  "verify.unverified_min_confidence":
    "retired: findings the verifier could not confirm are never posted inline (serious ones are listed for a human); see verify.inline",
};

/** The retirement note of `key`, if it is a retired setting (own keys only: `constructor` is not a setting). */
function retiredSetting(key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(RETIRED_SETTINGS, key) ? RETIRED_SETTINGS[key] : undefined;
}

export function settingField(key: string): SettingField | undefined {
  return BY_KEY.get(key);
}

export function isSettingKey(key: string): key is SettingKey {
  return BY_KEY.has(key);
}

export const SETTING_KEYS: readonly SettingKey[] = REVIEW_SETTINGS.map((f) => f.key);
/** Keys `.prunae.yaml` may only set under `repoFileOverrides: "all"`. */
export const COST_SETTING_KEYS: readonly SettingKey[] = REVIEW_SETTINGS.filter((f) => "cost" in f && f.cost).map((f) => f.key);

/** Opt-in analyses a pull request must not switch on for itself: `.prunae.yaml` never sets them. */
const DASHBOARD_ONLY_KEYS: ReadonlySet<string> = new Set<SettingKey>(["ci.enabled", "intent.enabled", "regression.enabled", "repeats.enabled", "local.enabled"]);

/** Whether a `.prunae.yaml` value for `key` is honoured under `guard`. */
export function fileMayOverride(key: SettingKey, guard: RepoFileOverrides): boolean {
  if (DASHBOARD_ONLY_KEYS.has(key)) return false;
  return guard === "all" || !BY_KEY.get(key)?.cost;
}

// ---------------------------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------------------------

type Checked = { ok: true; value: unknown } | { ok: false; error: string } | { ok: "unset" };

function describeKind(kind: SettingKind): string {
  switch (kind.type) {
    case "enum":
      return `one of ${kind.options.join(", ")}`;
    case "boolean":
      return "true or false";
    case "integer":
      return `an integer from ${kind.min} to ${kind.max}`;
    case "ratio":
      return "a number from 0 to 1";
    case "text":
      return kind.token ? `a single word up to ${kind.maxLength} characters` : `text up to ${kind.maxLength} characters`;
    case "globs":
      return `a list of up to ${kind.maxItems} globs`;
    case "choices":
      return `auto or a list of ${kind.options.join(", ")}`;
  }
}

/** Validates and normalizes one value. `unset`: empty input that means "inherit". */
function check(field: SettingField, raw: unknown): Checked {
  const kind = field.kind;
  const bad = (): Checked => ({ ok: false, error: `expected ${describeKind(kind)}` });
  if (raw === null || raw === undefined) return { ok: "unset" };
  switch (kind.type) {
    case "enum": {
      // YAML 1.1 reads a bare `off` / `no` as `false`.
      if (raw === false && kind.options.includes("off")) return { ok: true, value: "off" };
      if (typeof raw !== "string") return bad();
      const value = raw.trim().toLowerCase();
      if (value === "") return { ok: "unset" };
      return kind.options.includes(value) ? { ok: true, value } : bad();
    }
    case "boolean":
      return typeof raw === "boolean" ? { ok: true, value: raw } : bad();
    case "integer":
      return typeof raw === "number" && Number.isInteger(raw) && raw >= kind.min && raw <= kind.max ? { ok: true, value: raw } : bad();
    case "ratio":
      return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? { ok: true, value: raw } : bad();
    case "text": {
      if (typeof raw !== "string") return bad();
      const value = kind.multiline ? raw.replace(/\r\n?/g, "\n").trim() : raw.trim();
      if (value === "") return { ok: "unset" };
      if (value.length > kind.maxLength) return bad();
      if (kind.token && /\s/.test(value)) return bad();
      if (!kind.multiline && /\n/.test(value)) return bad();
      return { ok: true, value };
    }
    case "globs": {
      const list = typeof raw === "string" ? [raw] : raw;
      if (!Array.isArray(list)) return bad();
      const out: string[] = [];
      for (const item of list) {
        if (typeof item !== "string") return bad();
        const glob = item.trim();
        if (glob === "") continue;
        if (glob.length > kind.maxLength) return bad();
        if (!out.includes(glob)) out.push(glob);
      }
      if (out.length === 0) return { ok: "unset" };
      if (out.length > kind.maxItems) return bad();
      return { ok: true, value: out };
    }
    case "choices": {
      const list = typeof raw === "string" ? raw.split(",") : raw;
      if (!Array.isArray(list)) return bad();
      const out: string[] = [];
      for (const item of list) {
        if (typeof item !== "string") return bad();
        const value = item.trim().toLowerCase();
        if (value === "") continue;
        if (value === "auto" && list.length === 1) return { ok: true, value: "auto" };
        if (!kind.options.includes(value)) return bad();
        if (!out.includes(value)) out.push(value);
      }
      return out.length === 0 ? { ok: "unset" } : { ok: true, value: out };
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface LayerResult {
  layer: ProfileLayer;
  warnings: string[];
}

/**
 * Validates a flat layer (`{ "comments.max_inline": 10 }`): dashboard input and stored rows. Unknown keys and invalid
 * values are dropped with a warning; empty values mean "inherit" and are dropped silently. `fieldOf` may widen a
 * field's limits.
 */
export function sanitizeLayer(raw: unknown, label: string, fieldOf: (field: SettingField) => SettingField = (field) => field): LayerResult {
  const out: Record<string, unknown> = {};
  const warnings: string[] = [];
  if (raw === undefined || raw === null) return { layer: {}, warnings };
  if (!isPlainObject(raw)) return { layer: {}, warnings: [`${label}: settings must be a mapping`] };
  for (const [key, value] of Object.entries(raw)) {
    const field = BY_KEY.get(key);
    if (!field && retiredSetting(key) !== undefined) continue;
    if (!field) {
      warnings.push(`${label}: unknown setting "${key}"`);
      continue;
    }
    const checked = check(fieldOf(field), value);
    if (checked.ok === true) out[key] = checked.value;
    else if (checked.ok === false) warnings.push(`${label}: ${key} ${checked.error}`);
  }
  return { layer: out as ProfileLayer, warnings };
}

const FILE_LABEL = ".prunae.yaml review";

/**
 * Reads the `review:` section of `.prunae.yaml` (already parsed into plain values) into a layer. Nested mappings map
 * onto dotted keys (`comments: { max_inline: 10 }` → `comments.max_inline`); shorthands such as
 * `models: { review: gpt-5.2 }` are accepted. Anything it does not understand is a warning, never an error.
 */
export function fileLayerFromYaml(review: unknown): LayerResult {
  if (review === undefined || review === null) return { layer: {}, warnings: [] };
  if (!isPlainObject(review)) return { layer: {}, warnings: [`${FILE_LABEL}: must be a mapping; ignored`] };
  const flat: Record<string, unknown> = {};
  const warnings: string[] = [];
  const firstPath = new Map<string, string>();
  const walk = (node: Record<string, unknown>, prefix: string) => {
    for (const [name, value] of Object.entries(node)) {
      const path = prefix === "" ? name : `${prefix}.${name}`;
      const nested = isPlainObject(value) && FIELDS.some((f) => f.key.startsWith(`${path}.`));
      if (nested) {
        walk(value, path);
        continue;
      }
      const field = BY_PATH.get(path);
      const retired = retiredSetting(path);
      if (!field && retired !== undefined) {
        warnings.push(`${FILE_LABEL}.${path}: ${retired}; ignored`);
        continue;
      }
      if (!field) {
        warnings.push(`${FILE_LABEL}.${path}: unknown setting; ignored`);
        continue;
      }
      const first = firstPath.get(field.key);
      if (first !== undefined) {
        warnings.push(`${FILE_LABEL}.${path}: ${field.key} is already set by review.${first}; the first value is used`);
        continue;
      }
      firstPath.set(field.key, path);
      flat[field.key] = value;
    }
  };
  walk(review, "");
  const sanitized = sanitizeLayer(flat, FILE_LABEL);
  return {
    layer: sanitized.layer,
    warnings: [...warnings, ...sanitized.warnings.map((w) => `${w.replace(`${FILE_LABEL}: `, `${FILE_LABEL}.`)}; using the lower layer`)],
  };
}

/** Validates a dashboard edit: every problem, so the mutation can reject it as a whole. */
export function validateLayerInput(raw: unknown): { layer: ProfileLayer; errors: string[] } {
  const { layer, warnings } = sanitizeLayer(raw, "review settings");
  const errors = warnings.map((w) => w.replace(/^review settings: /, ""));
  // Stored layers drop retired keys silently; an edit that still sends one is told why it is gone.
  if (isPlainObject(raw)) {
    for (const key of Object.keys(raw)) {
      const retired = BY_KEY.has(key) ? undefined : retiredSetting(key);
      if (retired !== undefined) errors.push(`${key}: ${retired}`);
    }
  }
  return { layer, errors };
}

// ---------------------------------------------------------------------------------------------------------------
// Stored layers (dashboard rows)
// ---------------------------------------------------------------------------------------------------------------

/** The repository budget a row gets when nothing chose one (`REPO_DEFAULTS.timeBudgetSeconds`). */
export const LEGACY_DEFAULT_BUDGET_SECONDS = 300;

export interface RepoProfileRow {
  reviewProfile?: unknown;
  reviewModel?: string;
  mechanicalModel?: string;
  reviewInstructions?: string;
  timeBudgetSeconds?: number;
}

/**
 * The repository layer of a `repositories` row. Rows written before review profiles existed carry their settings in
 * `reviewModel`, `mechanicalModel`, `reviewInstructions` and `timeBudgetSeconds` (the untouched default 300 reads as
 * "inherit"); `reviewProfile` overrides them key by key.
 */
export function repoLayerFromRow(row: RepoProfileRow): LayerResult {
  const legacy: Record<string, unknown> = {};
  if (row.reviewModel?.trim()) legacy["models.review.model"] = row.reviewModel;
  if (row.mechanicalModel?.trim()) legacy["models.mechanical.model"] = row.mechanicalModel;
  if (row.reviewInstructions?.trim()) legacy.instructions = row.reviewInstructions;
  if (row.timeBudgetSeconds !== undefined && row.timeBudgetSeconds !== LEGACY_DEFAULT_BUDGET_SECONDS) {
    legacy["budget.time_seconds"] = row.timeBudgetSeconds;
  }
  const merged = isPlainObject(row.reviewProfile) ? { ...legacy, ...row.reviewProfile } : legacy;
  return sanitizeLayer(merged, "repository review profile");
}

/** The legacy columns a repository layer mirrors, so readers of the old fields keep working. */
export function legacyRepoColumns(layer: ProfileLayer): {
  reviewModel: string | undefined;
  mechanicalModel: string | undefined;
  reviewInstructions: string | undefined;
  timeBudgetSeconds: number;
} {
  return {
    reviewModel: layer["models.review.model"],
    mechanicalModel: layer["models.mechanical.model"],
    reviewInstructions: layer.instructions,
    timeBudgetSeconds: layer["budget.time_seconds"] ?? LEGACY_DEFAULT_BUDGET_SECONDS,
  };
}

/** Org model roles (`orgSettings.modelRoles`) as the review settings they carry. */
export interface ModelRoleSetting {
  role: "review" | "critique" | "chat" | "mechanical";
  model: string;
  reasoning: ReasoningEffortSetting;
  endpointId?: string;
}

const ROLE_KEYS = {
  review: { model: "models.review.model", reasoning: "models.review.reasoning" },
  critique: { model: "models.verify.model", reasoning: "models.verify.reasoning" },
  mechanical: { model: "models.mechanical.model", reasoning: undefined },
} as const satisfies Partial<Record<ModelRoleSetting["role"], { model: SettingKey; reasoning: SettingKey | undefined }>>;

/** Keys the org layer keeps in `modelRoles` (with the role's endpoint) instead of `reviewDefaults`. */
export const MODEL_ROLE_KEYS: readonly SettingKey[] = Object.values(ROLE_KEYS).flatMap((k) => [k.model, ...(k.reasoning ? [k.reasoning] : [])]);

/** The org layer: model roles (models and reasoning) plus `orgSettings.reviewDefaults`. */
export function orgLayerFromSettings(settings: { reviewDefaults?: unknown; modelRoles?: readonly ModelRoleSetting[] } | null | undefined): LayerResult {
  const fromRoles: Record<string, unknown> = {};
  for (const role of settings?.modelRoles ?? []) {
    const keys = role.role === "chat" ? undefined : ROLE_KEYS[role.role];
    if (!keys) continue;
    if (typeof role.model === "string" && role.model.trim()) fromRoles[keys.model] = role.model;
    // `auto` is the field default: a role row always carries a reasoning value, so `auto` means "not pinned".
    if (keys.reasoning && role.reasoning !== "auto") fromRoles[keys.reasoning] = role.reasoning;
  }
  const stored = isPlainObject(settings?.reviewDefaults) ? settings.reviewDefaults : {};
  const fromDefaults = Object.fromEntries(Object.entries(stored).filter(([key]) => !(MODEL_ROLE_KEYS as readonly string[]).includes(key)));
  return sanitizeLayer({ ...fromRoles, ...fromDefaults }, "org review defaults");
}

/**
 * Folds an org layer back into `modelRoles` (keeping each role's endpoint and the chat role) and the rest of the
 * layer (`reviewDefaults`). A role with no model, no reasoning and no endpoint is removed.
 */
export function splitOrgLayer(
  layer: ProfileLayer,
  roles: readonly ModelRoleSetting[],
): { modelRoles: ModelRoleSetting[]; reviewDefaults: ProfileLayer } {
  const reviewDefaults: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(layer)) if (!(MODEL_ROLE_KEYS as readonly string[]).includes(key)) reviewDefaults[key] = value;
  const out: ModelRoleSetting[] = roles.filter((r) => r.role === "chat").map((r) => ({ ...r }));
  for (const [role, keys] of Object.entries(ROLE_KEYS) as [keyof typeof ROLE_KEYS, (typeof ROLE_KEYS)[keyof typeof ROLE_KEYS]][]) {
    const existing = roles.find((r) => r.role === role);
    const model = (layer[keys.model] as string | undefined) ?? "";
    const reasoning = keys.reasoning ? (layer[keys.reasoning] as ReasoningEffortSetting | undefined) : undefined;
    if (model === "" && reasoning === undefined && existing?.endpointId === undefined) continue;
    out.push({
      role,
      ...(existing?.endpointId !== undefined ? { endpointId: existing.endpointId } : {}),
      model,
      // A role row always carries a reasoning value: `auto` for review and verify; the mechanical role keeps its own
      // (its calls never think).
      reasoning: reasoning ?? (role === "mechanical" ? (existing?.reasoning ?? "none") : "auto"),
    });
  }
  return { modelRoles: out, reviewDefaults: reviewDefaults as ProfileLayer };
}

// ---------------------------------------------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------------------------------------------

export interface ReviewProfile {
  version: 1;
  level: ReviewLevel;
  values: ProfileValues;
  /** Which layer each effective value came from. */
  sources: Record<SettingKey, ProfileSource>;
  repoFileOverrides: RepoFileOverrides;
  /** Invalid or ignored values (each fell back to the lower layer). */
  warnings: string[];
}

export interface ResolveProfileInput {
  org?: ProfileLayer;
  repo?: ProfileLayer;
  file?: ProfileLayer;
  repoFileOverrides?: RepoFileOverrides;
  /** Warnings gathered while reading the layers, carried into the profile. */
  warnings?: readonly string[];
}

/** The values of a level preset (defaults with the level's overrides), every key included. */
export function presetValues(level: ReviewLevel): ProfileValues {
  const values: Record<string, unknown> = {};
  for (const field of FIELDS) {
    const preset = field.presets?.[level];
    const value = preset !== undefined ? preset : field.default;
    values[field.key] = Array.isArray(value) ? [...(value as unknown[])] : value;
  }
  values.level = level;
  return values as ProfileValues;
}

function combine(field: SettingField, lower: unknown, upper: unknown): unknown {
  if (field.combine !== "append") return upper;
  if (field.kind.type === "globs") {
    const list = (value: unknown): string[] => (typeof value === "string" ? [value] : Array.isArray(value) ? value : []);
    return [...new Set([...list(lower), ...list(upper)])];
  }
  const parts = [lower, upper].filter((p): p is string => typeof p === "string" && p.trim() !== "");
  return parts.join("\n\n");
}

/** Merges the layers over the effective level's preset, recording each key's source. */
export function resolveReviewProfile(input: ResolveProfileInput = {}): ReviewProfile {
  const guard = input.repoFileOverrides ?? DEFAULT_REPO_FILE_OVERRIDES;
  const warnings = [...(input.warnings ?? [])];
  let level: ReviewLevel = DEFAULT_REVIEW_LEVEL;
  for (const name of PROFILE_LAYERS) level = input[name]?.level ?? level;

  const values = presetValues(level) as Record<string, unknown>;
  const sources = Object.fromEntries(FIELDS.map((f) => [f.key, "default"])) as Record<SettingKey, ProfileSource>;
  for (const name of PROFILE_LAYERS) {
    const layer = input[name];
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer)) {
      const field = BY_KEY.get(key);
      if (!field || value === undefined) continue;
      if (name === "file" && !fileMayOverride(key as SettingKey, guard)) {
        if (DASHBOARD_ONLY_KEYS.has(key)) { warnings.push(`${key} is set only in the dashboard`); continue; }
        warnings.push(`${FILE_LABEL}.${key}: ignored; models, reasoning, the time budget and generation samples are set in the dashboard (repoFileOverrides: behavior)`);
        continue;
      }
      values[key] = combine(field, values[key], value);
      sources[key as SettingKey] = name;
    }
  }
  return { version: 1, level, values: values as ProfileValues, sources, repoFileOverrides: guard, warnings };
}

/** The limits of a merged value: `append` settings hold up to one full value per layer (over the preset's). */
function mergedField(field: SettingField): SettingField {
  const { kind } = field;
  if (field.combine !== "append") return field;
  const layers = PROFILE_LAYERS.length;
  if (kind.type === "globs") return { ...field, kind: { ...kind, maxItems: kind.maxItems * (layers + 1) } };
  if (kind.type === "text") return { ...field, kind: { ...kind, maxLength: (kind.maxLength + 2) * (layers + 1) } };
  return field;
}

/** Re-validates a profile read back from storage (an R2 trace), or `null` when it is not one. */
export function reviveReviewProfile(raw: unknown): ReviewProfile | null {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.values) || !isPlainObject(raw.sources)) return null;
  const level = typeof raw.level === "string" && (REVIEW_LEVELS as readonly string[]).includes(raw.level) ? (raw.level as ReviewLevel) : null;
  if (!level) return null;
  const { layer, warnings: revived } = sanitizeLayer(raw.values, "stored profile", mergedField);
  const values = { ...presetValues(level), ...layer } as Record<string, unknown>;
  for (const field of FIELDS) if (!(field.key in layer) && field.default === undefined) delete values[field.key];
  const sources = Object.fromEntries(
    FIELDS.map((f) => {
      const s = (raw.sources as Record<string, unknown>)[f.key];
      return [f.key, typeof s === "string" && (PROFILE_SOURCES as readonly string[]).includes(s) ? s : "default"];
    }),
  ) as Record<SettingKey, ProfileSource>;
  const guard = raw.repoFileOverrides === "all" ? "all" : "behavior";
  const warnings = [
    ...(Array.isArray(raw.warnings) ? raw.warnings.filter((w): w is string => typeof w === "string") : []),
    ...revived,
  ];
  return { version: 1, level, values: values as ProfileValues, sources, repoFileOverrides: guard, warnings };
}

// ---------------------------------------------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------------------------------------------

/** A short human rendering of one value (`—` when unset). */
export function formatSettingValue(key: SettingKey | string, value: unknown): string {
  const field = BY_KEY.get(key);
  if (value === undefined || value === null || value === "") return "—";
  if (!field) return String(value);
  switch (field.kind.type) {
    case "boolean":
      return value ? "on" : "off";
    case "integer":
      return field.kind.unit ? `${String(value)} ${field.kind.unit}` : String(value);
    case "ratio":
      return typeof value === "number" ? value.toFixed(2) : String(value);
    case "globs":
      return Array.isArray(value) && value.length > 0 ? value.join(", ") : "none";
    case "choices":
      return Array.isArray(value) ? value.join(", ") : String(value);
    case "text":
      return typeof value === "string" && value.length > 60 ? `${value.slice(0, 59)}…` : String(value);
    default:
      return String(value);
  }
}

/** One diagnostics line: `profile: balanced (repo) · max 15 inline · floor medium · nits summary`. */
export function formatProfileLine(profile: ReviewProfile): string {
  const v = profile.values;
  const parts = [
    `profile: ${profile.level} (${PROFILE_SOURCE_LABELS[profile.sources.level]})`,
    `max ${v["comments.max_inline"]} inline`,
    `floor ${v["comments.min_severity"]}`,
    `nits ${v["comments.nits"]}`,
  ];
  if (!v["passes.system"]) parts.push("whole-PR pass off");
  if (!v["passes.security"]) parts.push("security pass off");
  if (!v.incremental) parts.push("incremental off");
  if (v["gates.quote"] !== "required") parts.push(`quote gate ${v["gates.quote"]}`);
  if (!v["gates.hedging"]) parts.push("hedging gate off");
  if (v["gates.rejected_memory"] !== "repo") parts.push(`rejected memory ${v["gates.rejected_memory"].replace(/_/g, " ")}`);
  if (v["verify.inline"] !== "confirmed_only") parts.push("likely findings inline");
  if (v["verify.rounds"] !== 2) parts.push(`${v["verify.rounds"]} verifier lookup round${v["verify.rounds"] === 1 ? "" : "s"}`);
  const passes = v["generation.concern_passes"];
  if (passes !== "auto") parts.push(`passes ${passes.join(",")}`);
  if (v["generation.samples"] > 1) parts.push(`${v["generation.samples"]} samples`);
  if (v["paths.ignore"].length > 0) parts.push(`${v["paths.ignore"].length} ignored glob${v["paths.ignore"].length === 1 ? "" : "s"}`);
  if (v["paths.include"].length > 0) parts.push(`${v["paths.include"].length} always-reviewed glob${v["paths.include"].length === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

const YAML_RESERVED = /^(?:true|false|yes|no|on|off|null|~|y|n)$/i;

function yamlScalar(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  const text = String(value);
  if (/^[A-Za-z][\w./-]*$/.test(text) && !YAML_RESERVED.test(text)) return text;
  return JSON.stringify(text);
}

/**
 * The profile's effective values as a `.prunae.yaml` `review:` section (readable by Prunae's YAML subset). Unset keys
 * are left out; cost keys only appear when `.prunae.yaml` may set them.
 */
export function renderProfileYaml(values: Partial<ProfileValues>, options: { repoFileOverrides?: RepoFileOverrides; header?: string } = {}): string {
  const guard = options.repoFileOverrides ?? DEFAULT_REPO_FILE_OVERRIDES;
  type Node = Map<string, Node | unknown>;
  const root: Node = new Map();
  for (const field of FIELDS) {
    const value = (values as Record<string, unknown>)[field.key];
    if (value === undefined || value === "") continue;
    if (!fileMayOverride(field.key as SettingKey, guard)) continue;
    const segments = field.key.split(".");
    let node = root;
    for (const segment of segments.slice(0, -1)) {
      let next = node.get(segment);
      if (!(next instanceof Map)) {
        next = new Map();
        node.set(segment, next);
      }
      node = next as Node;
    }
    node.set(segments[segments.length - 1] as string, value);
  }
  const lines: string[] = [];
  if (options.header) for (const line of options.header.split("\n")) lines.push(`# ${line}`);
  if (guard === "behavior") lines.push("# Models, reasoning, the time budget and generation samples are set in the Prunae dashboard (repoFileOverrides: behavior).");
  lines.push("review:");
  const emit = (node: Node, depth: number) => {
    const pad = "  ".repeat(depth);
    for (const [name, value] of node) {
      if (value instanceof Map) {
        lines.push(`${pad}${name}:`);
        emit(value as Node, depth + 1);
      } else if (Array.isArray(value)) {
        lines.push(`${pad}${name}: [${value.map((item) => JSON.stringify(String(item))).join(", ")}]`);
      } else if (typeof value === "string" && value.includes("\n")) {
        lines.push(`${pad}${name}: |`);
        for (const line of value.split("\n")) lines.push(line === "" ? "" : `${pad}  ${line}`);
      } else {
        lines.push(`${pad}${name}: ${yamlScalar(value)}`);
      }
    }
  };
  emit(root, 1);
  return `${lines.join("\n")}\n`;
}
