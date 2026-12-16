/**
 * Learned-rule proposals from finding feedback (freecorps/prunae#21).
 *
 * A dismissed finding becomes a `pending` rule at once with a deterministic draft (so the proposal never depends on an
 * LLM being reachable); when the repository has a model, a mechanical, non-thinking call (`reasoningMode: "none"`)
 * then rewrites it into a concise scoped rule. A human approves or rejects every proposal.
 */
import { parseLooseJson } from "../review/tools.ts";

export const RULE_MIN_LENGTH = 12;
export const RULE_MAX_LENGTH = 500;

export interface FeedbackFinding {
  path: string;
  line: number;
  title: string;
  body: string;
  category: string;
  severity: string;
}

export interface RuleDraft {
  rule: string;
  pathGlob?: string;
  rationale?: string;
}

/** A repository-relative glob (no leading `/`, no whitespace, no `..`), or the reason it is not one. */
export function validatePathGlob(value: string): string | null {
  const glob = value.trim();
  if (glob === "") return null;
  if (/\s/.test(glob)) return "globs can't contain spaces";
  if (glob.startsWith("/")) return "use a repository-relative glob, e.g. src/api/**";
  if (glob.split("/").includes("..")) return "globs can't climb out of the repository (..)";
  if (glob.length > 200) return "keep the glob under 200 characters";
  return null;
}

export function validateRuleText(value: string): string | null {
  const text = value.trim();
  if (text.length < RULE_MIN_LENGTH) return `describe the rule in at least ${RULE_MIN_LENGTH} characters`;
  if (text.length > RULE_MAX_LENGTH) return `keep the rule under ${RULE_MAX_LENGTH} characters`;
  return null;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The directory glob a finding's path suggests: `src/billing/invoice.ts` → `src/billing/**`. */
export function directoryGlob(path: string): string | undefined {
  const slash = path.lastIndexOf("/");
  return slash > 0 ? `${path.slice(0, slash)}/**` : undefined;
}

/** The proposal written before (or without) the model: scoped to the finding's directory. */
export function deterministicRuleDraft(finding: FeedbackFinding, reason: string | undefined): RuleDraft {
  const glob = directoryGlob(finding.path);
  const why = reason?.trim() ? clip(reason, 240) : undefined;
  const rule = clip(
    `Do not report "${clip(finding.title, 120)}" (${finding.category}) ${glob ? `in ${glob}` : "in this repository"} unless the code proves the defect can happen${why ? `; reviewers said: ${why}` : ""}.`,
    RULE_MAX_LENGTH,
  );
  return {
    rule,
    ...(glob ? { pathGlob: glob } : {}),
    rationale: clip(`Proposed from dismissed finding at ${finding.path}:${finding.line}${why ? ` — ${why}` : ""}`, 400),
  };
}

export const RULE_DRAFT_SYSTEM_PROMPT = [
  "You turn a dismissed code-review finding into one concise, scoped review rule for future reviews of this repository.",
  "The rule tells the reviewer what NOT to flag (or what the team prefers), in one or two sentences, without naming this one PR.",
  'Answer with JSON only: {"rule": string, "pathGlob": string | null, "rationale": string}. pathGlob is a repository-relative glob such as "src/billing/**", or null when the rule applies everywhere.',
].join("\n");

export type DraftMessage = { role: "system"; content: string } | { role: "user"; content: string };

export function ruleDraftMessages(finding: FeedbackFinding, reason: string | undefined): DraftMessage[] {
  return [
    { role: "system", content: RULE_DRAFT_SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        `<finding path="${finding.path}" line="${finding.line}" severity="${finding.severity}" category="${finding.category}">`,
        finding.title,
        "",
        clip(finding.body, 1_500),
        "</finding>",
        "",
        `<dismissal_reason>${reason?.trim() ? clip(reason, 800) : "(none given)"}</dismissal_reason>`,
      ].join("\n"),
    },
  ];
}

/** The model's draft, validated; `null` when it is unusable (the deterministic draft then stays). */
export function parseRuleDraft(text: string): RuleDraft | null {
  let value: unknown;
  try {
    value = parseLooseJson(text);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const rule = typeof o.rule === "string" ? clip(o.rule, RULE_MAX_LENGTH) : "";
  if (validateRuleText(rule) !== null) return null;
  const glob = typeof o.pathGlob === "string" ? o.pathGlob.trim() : "";
  const rationale = typeof o.rationale === "string" && o.rationale.trim() !== "" ? clip(o.rationale, 400) : undefined;
  return {
    rule,
    ...(glob !== "" && validatePathGlob(glob) === null ? { pathGlob: glob } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
  };
}
