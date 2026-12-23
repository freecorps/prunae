import { DurableObject } from "cloudflare:workers";
import { createEmberWorker } from "@freecorps/ember-runtime";
import { app, functions, http, schema, triggers } from "../src/app.ts";
import * as testSeed from "./seed.ts";

export { Shard, System } from "@freecorps/ember-runtime";

/** Empty object whose SQLite a test drives with its own engine (`rollups.test.ts`: a shard before and after a deploy). */
export class Scratch extends DurableObject {}

export default createEmberWorker({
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
