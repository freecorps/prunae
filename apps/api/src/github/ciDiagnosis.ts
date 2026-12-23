import { v } from "@freecorps/ember-server";

export const ciDiagnosis = v.object({
  state: v.union(v.literal("completed"), v.literal("partial"), v.literal("unavailable")),
  kind: v.union(v.literal("compiler"), v.literal("test"), v.literal("infrastructure"), v.literal("job")),
  testFile: v.optional(v.string()),
  jobId: v.optional(v.number()),
  step: v.optional(v.number()),
  location: v.optional(v.object({ path: v.string(), line: v.number() })),
});
