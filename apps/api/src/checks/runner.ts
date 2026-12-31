/**
 * Pre-merge checks and the Merge Gate.
 *
 * `.prunae.yaml` (repository root) may declare natural-language checks, the gate policy and the visual-review routes:
 *
 * ```yaml
 * checks:
 *   - name: Migration safety
 *     instructions: Every new SQL migration must be reversible and must not drop a column in the same release.
 *     paths: ["migrations/**"]        # optional: only evaluated when the PR touches a matching file
 *     severity: high                  # critical | high | medium | low | info (default medium)
 *     blocking: true                  # a failure blocks the merge (default: warns)
 * merge_gate:
 *   block_on: [critical, high]        # OSV advisory severities that block (default critical, high)
 *   block_on_request_changes: true    # a `request_changes` review verdict blocks (default true)
 * visual:
 *   routes: ["/", "/pricing"]
 *   vision: false
 * review:                           # review profile overrides (docs/CONFIG.md), read from the PR base
 *   level: quiet
 *   comments: { max_inline: 5 }
 * ```
 *
 * The checks that apply are evaluated in ONE mechanical LLM call (`reasoningMode: "none"`) that must answer through
 * the `submit_check_results` tool, over the changed files their `paths` match. When those do not fit in one prompt, each
 * set of files gets its own call. Anything missing from the answer, and a check whose files could not all be read, is an
 * `error` outcome, never a silent pass.
 * {@link decideMergeGate} then folds OSV advisories, check outcomes and the review verdict into `pass` | `warn` |
 * `block`, deterministically.
 */
import { diffFilePath, fileLayerFromYaml, matchGlob, parseUnifiedDiff, type LayerResult, type Severity } from "@freecorps/prunae-core";
import type { LlmRequest, LlmResult } from "../llm/client.ts";
import { runStructured } from "../llm/structured.ts";
import type { LlmToolDefinition } from "../llm/types.ts";
import type { Advisory, AdvisorySeverity } from "./osv.ts";
import { parseYaml, yamlObject, YamlError, type YamlValue } from "./yaml.ts";

export const CHECKS_CHECK_RUN_NAME = "prunae/checks";
export const CONFIG_FILE_NAMES = [".prunae.yaml", ".prunae.yml"] as const;

const SEVERITIES: readonly Severity[] = ["critical", "high", "medium", "low", "info"];
const ADVISORY_SEVERITIES: readonly AdvisorySeverity[] = ["critical", "high", "medium", "low", "unknown"];

export interface NaturalLanguageCheck {
  name: string;
  instructions: string;
  paths: string[];
  severity: Severity;
  blocking: boolean;
}

export interface MergeGatePolicy {
  blockOn: AdvisorySeverity[];
  blockOnRequestChanges: boolean;
}

export interface VisualConfig {
  routes: string[];
  vision: boolean;
}

export interface PrunaeConfig {
  checks: NaturalLanguageCheck[];
  mergeGate: MergeGatePolicy;
  visual: VisualConfig | null;
  /**
   * The `review:` section as a review-profile layer. Its warnings stay separate from the checks' own: a bad review
   * value falls back to the lower layer and never affects the gate.
   */
  review: LayerResult;
  /** An unreadable policy or invalid document shape prevents gate evaluation. */
  error?: string;
  /** Individual entries may be invalid while the remaining checks still apply. */
  warnings: string[];
}

export const DEFAULT_MERGE_GATE: MergeGatePolicy = { blockOn: ["critical", "high"], blockOnRequestChanges: true };

/** An unreadable or malformed policy: the error, also reported as a review-profile warning. */
export function unreadableConfig(error: string): PrunaeConfig {
  const config = emptyConfig();
  config.error = error;
  config.review.warnings.push(`${error}; review settings from .prunae.yaml are ignored`);
  return config;
}

export function emptyConfig(): PrunaeConfig {
  return {
    checks: [],
    mergeGate: { ...DEFAULT_MERGE_GATE, blockOn: [...DEFAULT_MERGE_GATE.blockOn] },
    visual: null,
    review: { layer: {}, warnings: [] },
    warnings: [],
  };
}

function strings(value: YamlValue | undefined): string[] {
  if (typeof value === "string") return value.trim() === "" ? [] : [value.trim()];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim() !== "").map((v) => v.trim());
}

/** Reads `.prunae.yaml`. Syntax errors are distinct from recoverable check warnings. */
export function parsePrunaeConfig(text: string | null | undefined): PrunaeConfig {
  const config = emptyConfig();
  if (!text || text.trim() === "") return config;
  let root: YamlValue;
  try {
    root = parseYaml(text);
  } catch (error) {
    return unreadableConfig(error instanceof YamlError ? `.prunae.yaml: ${error.message}` : ".prunae.yaml could not be read");
  }
  const doc = yamlObject(root);
  if (!doc) return root !== null ? unreadableConfig(".prunae.yaml: the top level must be a mapping") : config;

  const checks = doc.checks;
  if (checks !== undefined && checks !== null && !Array.isArray(checks)) config.error = ".prunae.yaml: `checks` must be a list";
  const names = new Set<string>();
  (Array.isArray(checks) ? checks : []).forEach((item, k) => {
    const o = yamlObject(item);
    const name = typeof o?.name === "string" ? o.name.trim().slice(0, 100) : "";
    const instructions = typeof o?.instructions === "string" ? o.instructions.trim() : typeof o?.rule === "string" ? o.rule.trim() : "";
    if (!o || name === "" || instructions === "") {
      config.warnings.push(`.prunae.yaml: checks[${k}] needs a \`name\` and \`instructions\``);
      return;
    }
    if (names.has(name.toLowerCase())) {
      config.warnings.push(`.prunae.yaml: duplicate check name "${name}"`);
      return;
    }
    names.add(name.toLowerCase());
    const severity = typeof o.severity === "string" && (SEVERITIES as readonly string[]).includes(o.severity.toLowerCase()) ? (o.severity.toLowerCase() as Severity) : "medium";
    if (typeof o.severity === "string" && severity !== o.severity.toLowerCase()) config.warnings.push(`.prunae.yaml: check "${name}" has an unknown severity`);
    config.checks.push({
      name,
      instructions: instructions.slice(0, 2_000),
      paths: strings(o.paths ?? o.path),
      severity,
      blocking: o.blocking === true,
    });
  });
  if (config.checks.length > 20) {
    config.warnings.push(".prunae.yaml: only the first 20 checks are evaluated");
    config.checks = config.checks.slice(0, 20);
  }

  const gate = yamlObject(doc.merge_gate ?? doc.mergeGate);
  if (gate) {
    const blockOn = strings(gate.block_on ?? gate.blockOn).map((s) => s.toLowerCase());
    if (gate.block_on !== undefined || gate.blockOn !== undefined) {
      config.mergeGate.blockOn = ADVISORY_SEVERITIES.filter((s) => blockOn.includes(s));
    }
    const rc = gate.block_on_request_changes ?? gate.blockOnRequestChanges;
    if (typeof rc === "boolean") config.mergeGate.blockOnRequestChanges = rc;
  }

  const visual = yamlObject(doc.visual);
  if (visual) config.visual = { routes: strings(visual.routes), vision: visual.vision === true };
  config.review = fileLayerFromYaml(doc.review);
  return config;
}

function checkCovers(check: NaturalLanguageCheck, path: string): boolean {
  return check.paths.length === 0 || check.paths.some((glob) => matchGlob(glob, path));
}

/** The checks whose `paths` globs match a changed file (a check without `paths` always applies). */
export function applicableChecks(checks: readonly NaturalLanguageCheck[], changedPaths: readonly string[]): NaturalLanguageCheck[] {
  return checks.filter((c) => c.paths.length === 0 || changedPaths.some((p) => checkCovers(c, p)));
}

// ---------------------------------------------------------------------------------------------------------------
// Natural-language checks (one mechanical LLM call)
// ---------------------------------------------------------------------------------------------------------------

export type CheckOutcome = "pass" | "fail" | "error" | "skipped";

export interface CheckResult {
  name: string;
  severity: Severity;
  blocking: boolean;
  outcome: CheckOutcome;
  reason: string;
}

export const CHECKS_SYSTEM_PROMPT = [
  "You are Prunae's pre-merge check evaluator. You receive a pull request diff and a list of repository checks written",
  "in natural language. For EVERY check decide whether the pull request satisfies it, using only the diff as evidence.",
  "A check passes when the PR does not violate it (including when it does not touch what the check is about).",
  "A check fails only when the diff shows a concrete violation; quote the file and line in the reason.",
  "Answer by calling submit_check_results exactly once, with one result per check, using the check names verbatim.",
].join(" ");

export const SUBMIT_CHECK_RESULTS_TOOL: LlmToolDefinition = {
  name: "submit_check_results",
  description: "Report the outcome of every pre-merge check.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["results"],
    properties: {
      results: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["name", "passed", "reason"],
          properties: {
            name: { type: "string", description: "The check name, verbatim." },
            passed: { type: "boolean" },
            reason: { type: "string", description: "One or two sentences; cite file:line for a failure." },
          },
        },
      },
    },
  },
};

export function buildChecksPrompt(input: { title: string; checks: readonly NaturalLanguageCheck[]; diff: string }): string {
  const list = input.checks
    .map((c, k) => `${k + 1}. name: ${JSON.stringify(c.name)}\n${c.paths.length > 0 ? `   applies only to: ${c.paths.join(", ")}\n` : ""}   instructions: ${c.instructions.replace(/\n+/g, " ")}`)
    .join("\n");
  return `Pull request: ${input.title}\n\nChecks:\n${list}\n\nDiff:\n\`\`\`diff\n${input.diff}\n\`\`\``;
}

export type CompleteFn = (request: LlmRequest) => Promise<LlmResult>;

export interface EvaluateChecksInput {
  title: string;
  checks: readonly NaturalLanguageCheck[];
  /** The PR's whole unified diff. A call gets at most `maxDiffChars` of it, in whole files. */
  diff: string;
  /** Changed files `diff` does not have, because GitHub left their patch out. */
  omitted?: readonly string[];
  model: string;
  complete: CompleteFn;
  maxDiffChars?: number;
  deadlineMs?: number;
}

function errored(checks: readonly NaturalLanguageCheck[], reason: string): CheckResult[] {
  return checks.map((c) => ({ name: c.name, severity: c.severity, blocking: c.blocking, outcome: "error", reason }));
}

interface CheckEvaluation {
  results: CheckResult[];
  prompt: string;
  raw?: unknown;
}

/**
 * Evaluates `checks` over the files they cover. Never throws: failures become `error` outcomes, and so does a pass
 * given without reading every file the check covers.
 */
export async function evaluateNaturalLanguageChecks(input: EvaluateChecksInput): Promise<CheckEvaluation> {
  if (input.checks.length === 0) return { results: [], prompt: "" };
  const maxDiff = input.maxDiffChars ?? 60_000;
  const files = input.diff.split(/^(?=diff --git )/m).flatMap((text) => {
    const file = parseUnifiedDiff(text)[0];
    return file ? [{ path: diffFilePath(file), text }] : [];
  });
  const covered = (checks: readonly NaturalLanguageCheck[]) => files.filter((f) => checks.some((c) => checkCovers(c, f.path)));
  const size = (list: readonly { text: string }[]) => list.reduce((n, f) => n + f.text.length, 0);

  const groups = new Map<string, NaturalLanguageCheck[]>();
  if (size(covered(input.checks)) <= maxDiff) groups.set("", [...input.checks]);
  else {
    for (const check of input.checks) {
      const key = covered([check]).map((f) => f.path).join("\n");
      groups.set(key, [...(groups.get(key) ?? []), check]);
    }
  }
  const evaluations = await Promise.all([...groups.values()].map(async (checks): Promise<CheckEvaluation> => {
    let left = maxDiff;
    const unread = new Set(input.omitted ?? []);
    const shown = covered(checks).filter((f) => {
      if (f.text.length > left) {
        unread.add(f.path);
        return false;
      }
      left -= f.text.length;
      return true;
    });
    const missing = (check: NaturalLanguageCheck) => [...unread].filter((path) => checkCovers(check, path));
    const notRead = (check: NaturalLanguageCheck): CheckResult => {
      const paths = missing(check);
      const reason = `${paths.length} changed file(s) could not be read in full: ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}`;
      return { name: check.name, severity: check.severity, blocking: check.blocking, outcome: "error", reason };
    };
    // Without any of its files to read, the model could only judge a check on somebody else's.
    const blind = checks.filter((c) => missing(c).length > 0 && !shown.some((f) => checkCovers(c, f.path)));
    const asked = checks.filter((c) => !blind.includes(c));
    if (asked.length === 0) return { results: blind.map(notRead), prompt: "" };
    const evaluation = await evaluateTogether(input, asked, shown.map((f) => f.text).join(""));
    // A failure stands on the code it cites; only a pass needs every file.
    const results = evaluation.results.map((result, i) => {
      const check = asked[i] as NaturalLanguageCheck;
      return result.outcome === "pass" && missing(check).length > 0 ? notRead(check) : result;
    });
    results.push(...blind.map(notRead));
    return { ...evaluation, results };
  }));
  const byName = new Map(evaluations.flatMap((e) => e.results).map((r) => [r.name, r]));
  const raw = evaluations.flatMap((e) => (e.raw !== undefined ? [e.raw] : []));
  return {
    results: input.checks.map((c) => byName.get(c.name) as CheckResult),
    prompt: evaluations.map((e) => e.prompt).filter((p) => p !== "").join("\n\n"),
    ...(raw.length > 0 ? { raw: raw.length === 1 ? raw[0] : raw } : {}),
  };
}

/** One tool-forced LLM call: a result per check, in the order of `checks`. */
async function evaluateTogether(
  input: Pick<EvaluateChecksInput, "title" | "model" | "complete" | "deadlineMs">,
  checks: readonly NaturalLanguageCheck[],
  diff: string,
): Promise<CheckEvaluation> {
  const prompt = buildChecksPrompt({ title: input.title, checks, diff });
  type Answer = { name?: unknown; passed?: unknown; reason?: unknown };
  const request = {
    model: input.model,
    reasoningMode: "none" as const,
    messages: [
      { role: "system" as const, content: CHECKS_SYSTEM_PROMPT },
      { role: "user" as const, content: prompt },
    ],
    tools: [SUBMIT_CHECK_RESULTS_TOOL],
    toolChoice: { name: SUBMIT_CHECK_RESULTS_TOOL.name },
    maxOutputTokens: 2_000,
    temperature: 0,
    ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
  };
  // Read the answer from a tool call, recovered markup or JSON in the text; one repair call for an unreadable one.
  const outcome = await runStructured<Answer[]>({
    tool: SUBMIT_CHECK_RESULTS_TOOL,
    key: "results",
    parse: (payloads) => {
      let malformed = 0;
      for (const payload of payloads) {
        try {
          const args = JSON.parse(payload.raw) as { results?: unknown } | null;
          if (Array.isArray(args?.results) && args.results.length > 0) return { ok: true, value: args.results as Answer[] };
        } catch {
          malformed += 1;
        }
      }
      return { ok: false, error: "no check results", malformed: payloads.length > 0 && malformed === payloads.length };
    },
    primary: async () => {
      try {
        return { ok: true, result: await input.complete(request) };
      } catch (error) {
        return { ok: false, category: "error", error: error instanceof Error ? error.message.slice(0, 200) : "error" };
      }
    },
    repair: async (messages, tool) => {
      try {
        return { ok: true, result: await input.complete({ ...request, messages, tools: [tool], toolChoice: { name: tool.name } }) };
      } catch (error) {
        return { ok: false, category: "error", error: error instanceof Error ? error.message.slice(0, 200) : "error" };
      }
    },
  });
  if (!outcome.ok && outcome.result === undefined) {
    return { results: errored(checks, `evaluation failed: ${outcome.error.replace(/^error: /, "")}`), prompt };
  }
  const answers: Answer[] = outcome.ok ? outcome.value : [];
  const result = { text: outcome.result?.text ?? "" };
  if (answers.length === 0) return { results: errored(checks, "the model returned no check results"), prompt, raw: result.text };
  const byName = new Map(answers.filter((a) => typeof a.name === "string").map((a) => [String(a.name).trim().toLowerCase(), a]));
  const results = checks.map((check): CheckResult => {
    const answer = byName.get(check.name.toLowerCase());
    if (!answer || typeof answer.passed !== "boolean") {
      return { name: check.name, severity: check.severity, blocking: check.blocking, outcome: "error", reason: "no answer for this check" };
    }
    const reason = typeof answer.reason === "string" ? answer.reason.trim().slice(0, 600) : "";
    return { name: check.name, severity: check.severity, blocking: check.blocking, outcome: answer.passed ? "pass" : "fail", reason };
  });
  return { results, prompt, raw: answers };
}

// ---------------------------------------------------------------------------------------------------------------
// Merge Gate
// ---------------------------------------------------------------------------------------------------------------

export type GateDecision = "pass" | "warn" | "block";

export interface MergeGateInput {
  advisories: readonly Pick<Advisory, "id" | "package" | "version" | "severity" | "fixedVersion">[];
  checks: readonly CheckResult[];
  verdict?: "approve" | "comment" | "request_changes" | "partial";
  /** OSV could not be queried although dependencies changed. */
  osvError?: string;
  policy?: MergeGatePolicy;
}

export interface MergeGateResult {
  decision: GateDecision;
  reasons: string[];
  conclusion: "success" | "neutral" | "failure";
}

/**
 * `block` when an advisory's severity is in `policy.blockOn`, a blocking check failed, or (by default) the review asked
 * for changes; `warn` for any other advisory, failed / errored check, a partial review or an OSV outage; else `pass`.
 */
export function decideMergeGate(input: MergeGateInput): MergeGateResult {
  const policy = input.policy ?? DEFAULT_MERGE_GATE;
  const block: string[] = [];
  const warn: string[] = [];
  for (const a of input.advisories) {
    const label = `${a.id} (${a.severity}) in ${a.package}@${a.version}${a.fixedVersion ? ` — fixed in ${a.fixedVersion}` : ""}`;
    (policy.blockOn.includes(a.severity) ? block : warn).push(`Vulnerable dependency: ${label}`);
  }
  for (const c of input.checks) {
    if (c.outcome === "fail") (c.blocking ? block : warn).push(`Check failed: ${c.name}${c.reason ? ` — ${c.reason}` : ""}`);
    else if (c.outcome === "error") warn.push(`Check not evaluated: ${c.name}${c.reason ? ` — ${c.reason}` : ""}`);
  }
  if (input.verdict === "request_changes") (policy.blockOnRequestChanges ? block : warn).push("The review requested changes");
  else if (input.verdict === "partial") warn.push("The review is partial: some files were not reviewed");
  if (input.osvError) warn.push(`Dependency advisories unavailable: ${input.osvError}`);
  const decision: GateDecision = block.length > 0 ? "block" : warn.length > 0 ? "warn" : "pass";
  return {
    decision,
    reasons: [...block, ...warn],
    conclusion: decision === "block" ? "failure" : decision === "warn" ? "neutral" : "success",
  };
}

/** Check-run title and Markdown summary of a gate decision. */
export function renderGateReport(input: {
  gate: MergeGateResult;
  advisories: readonly Advisory[];
  checks: readonly CheckResult[];
  dependencies: number;
  warnings?: readonly string[];
}): { title: string; summary: string } {
  const icon = input.gate.decision === "block" ? "⛔" : input.gate.decision === "warn" ? "⚠️" : "✅";
  const title = `Merge Gate: ${input.gate.decision}${input.advisories.length > 0 ? ` · ${input.advisories.length} advisory(ies)` : ""}${
    input.checks.some((c) => c.outcome === "fail") ? ` · ${input.checks.filter((c) => c.outcome === "fail").length} failed check(s)` : ""
  }`;
  const lines = [`## ${icon} Merge Gate — **${input.gate.decision}**`, ""];
  if (input.gate.reasons.length > 0) lines.push(...input.gate.reasons.map((r) => `- ${r}`), "");
  lines.push(`### Dependency advisories (OSV)`, "");
  if (input.dependencies === 0) lines.push("No dependency manifest changes.");
  else if (input.advisories.length === 0) lines.push(`${input.dependencies} changed dependency(ies), no known advisories.`);
  else {
    lines.push("| Advisory | Severity | Package | Fixed in | Summary |", "|---|---|---|---|---|");
    for (const a of input.advisories.slice(0, 50)) {
      lines.push(`| [${a.id}](https://osv.dev/vulnerability/${encodeURIComponent(a.id)}) | ${a.severity} | \`${a.package}@${a.version}\` (${a.path}:${a.line}) | ${a.fixedVersion ?? "—"} | ${a.summary.replace(/\|/g, "\\|")} |`);
    }
  }
  lines.push("", "### Repository checks", "");
  if (input.checks.length === 0) lines.push("No `.prunae.yaml` checks apply to this pull request.");
  else {
    for (const c of input.checks) {
      const mark = c.outcome === "pass" ? "✅" : c.outcome === "fail" ? (c.blocking ? "⛔" : "⚠️") : c.outcome === "error" ? "❔" : "➖";
      lines.push(`- ${mark} **${c.name}** (${c.severity}${c.blocking ? ", blocking" : ""}): ${c.reason || c.outcome}`);
    }
  }
  if (input.warnings && input.warnings.length > 0) lines.push("", "> [!NOTE]", ...input.warnings.map((w) => `> ${w}`));
  return { title, summary: lines.join("\n") };
}
