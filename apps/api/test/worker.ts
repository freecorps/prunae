import { createEmberWorker } from "@freecorps/ember-runtime";
import { app, functions, http, schema } from "../src/app.ts";

export { Shard, System } from "@freecorps/ember-runtime";

export default createEmberWorker({
  schema,
  functions,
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
