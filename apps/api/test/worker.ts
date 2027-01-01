import { DurableObject } from "cloudflare:workers";
import { createEmberWorker } from "@freecorps/ember-runtime";
import { app, functions, http, schema, triggers } from "../src/app.ts";
import * as testSeed from "./seed.ts";

export { Shard, System } from "@freecorps/ember-runtime";

/** Empty object whose SQLite a test drives with its own engine (`rollups.test.ts`: a shard before and after a deploy). */
export class Scratch extends DurableObject {}

/** The copies of Better Auth's rows an organization's shard holds (production: `replicate` in `auth.config.ts`). */
const field = (name: string) => ({ name, type: "string" as const, optional: false });
const authReplicas = [
  { name: "auth:member", source: "auth", shardKind: "org", idType: "string" as const, fields: ["organizationId", "userId", "role"].map(field), indexes: [{ name: "by_userId", fields: ["userId"] }] },
  { name: "auth:organization", source: "auth", shardKind: "org", idType: "string" as const, fields: ["name"].map(field) },
  { name: "auth:user", source: "auth", shardKind: "org", idType: "string" as const, fields: ["name", "email"].map(field) },
];

export default createEmberWorker({
  replicas: { tables: authReplicas, sources: {} },
  schema,
  functions: { ...functions, testSeed },
  triggers,
  app,
  http,
  auth: {
    // Test tokens: `user:<sub>|<email>|<name>|<org>`; `org` (the active organization claim) only when non-empty.
    verify: (token) => {
      if (!token.startsWith("user:")) return null;
      const [subject, email, name, org] = token.slice(5).split("|");
      const claims = { ...(email ? { email } : {}), ...(name ? { name } : {}), ...(org ? { org } : {}) };
      return { subject: subject!, ...(Object.keys(claims).length > 0 ? { claims } : {}) };
    },
  },
  scheduler: { maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 100 },
  files: { gcGraceMs: 60_000 },
});
