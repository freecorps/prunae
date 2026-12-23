import { v } from "@freecorps/ember-server";

export const criterion = v.object({ line: v.number(), text: v.string() });
export const issueSnapshot = v.object({ number: v.number(), version: v.string(), items: v.array(criterion) });

export const decision = v.object({
  id: v.string(), status: v.union(v.literal("met"), v.literal("contradicted")), path: v.string(), line: v.number(),
});
