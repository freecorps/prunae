import { v } from "@freecorps/ember-server";

export const criterion = v.object({ line: v.number(), text: v.string() });
export const issueSnapshot = v.object({ number: v.number(), version: v.string(), items: v.array(criterion) });
