import { v } from "@freecorps/ember-server";

export const vBacktestConfig = v.object({
  label: v.string(),
  model: v.string(),
  reasoning: v.union(v.literal("none"), v.literal("low"), v.literal("medium"), v.literal("high")),
  promptRevision: v.string(),
  pipeline: v.optional(v.union(v.literal("single"), v.literal("staged"))),
  critiqueReasoning: v.optional(v.union(v.literal("none"), v.literal("low"), v.literal("medium"), v.literal("high"))),
});
