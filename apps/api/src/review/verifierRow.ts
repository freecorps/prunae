/**
 * The validator of a finding row's `verifier` field: the per-finding verifier's answer in a few small fields. The
 * full verification trace (every call, lookup and warning) is archived in R2 (`traces/<org>/<review>/critique.json`).
 */
import { v } from "@freecorps/ember-server";

/** The verifier's answer on a finding row (the full per-finding trace is in R2 `critique.json`). */
export const vFindingVerifier = v.object({
  verdict: v.union(v.literal("confirmed"), v.literal("refuted"), v.literal("undetermined")),
  reachable: v.boolean(),
  introducedByPr: v.boolean(),
  actionable: v.boolean(),
  /** `path:line` locations that decided the verdict. */
  decidingLines: v.array(v.string()),
  reason: v.optional(v.string()),
  correctedSeverity: v.optional(v.union(v.literal("critical"), v.literal("high"), v.literal("medium"), v.literal("low"), v.literal("info"))),
  /** Model calls and lookups the verification spent, and lookup rounds it ran. */
  calls: v.number(),
  lookups: v.number(),
  rounds: v.number(),
  /** The non-thinking retry ran. */
  retried: v.optional(v.boolean()),
  /** No verdict came back (every call failed or no time was left). */
  failed: v.optional(v.boolean()),
  /** The near-duplicate draft whose verification this row inherited. */
  duplicateOf: v.optional(v.string()),
});

