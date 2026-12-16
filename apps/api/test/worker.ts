import { createEmberWorker } from "@freecorps/ember-runtime";
import { app, functions, http, schema } from "../src/app.ts";

export { Shard, System } from "@freecorps/ember-runtime";

export default createEmberWorker({
  schema,
  functions,
  app,
  http,
  auth: {
    verify: (token) => {
      if (!token.startsWith("user:")) return null;
      const [subject, email, name] = token.slice(5).split("|");
      return {
        subject: subject!,
        ...(email || name ? { claims: { ...(email ? { email } : {}), ...(name ? { name } : {}) } } : {}),
      };
    },
  },
  scheduler: { maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 100 },
  files: { gcGraceMs: 60_000 },
});
