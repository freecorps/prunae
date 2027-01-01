// Wires Ember modules for `createEmberWorker` in tests (`ember deploy` generates the equivalent entry).
import schema from "../ember/schema.ts";
import app from "../ember/ember.config.ts";
import http from "../ember/http.ts";
import triggers from "../ember/triggers.ts";
import * as autofix from "../ember/autofix.ts";
import * as chat from "../ember/chat.ts";
import * as checks from "../ember/checks.ts";
import * as digests from "../ember/digests.ts";
import * as digestEmail from "../ember/digestEmail.ts";
import * as endpoints from "../ember/endpoints.ts";
import * as findings from "../ember/findings.ts";
import * as gates from "../ember/gates.ts";
import * as intent from "../ember/intent.ts";
import * as installations from "../ember/installations.ts";
import * as llm from "../ember/llm.ts";
import * as localReviews from "../ember/localReviews.ts";
import * as mcp from "../ember/mcp.ts";
import * as outboundWebhooks from "../ember/outboundWebhooks.ts";
import * as packageAlerts from "../ember/packageAlerts.ts";
import * as overview from "../ember/overview.ts";
import * as profiles from "../ember/profiles.ts";
import * as quality from "../ember/quality.ts";
import * as regressions from "../ember/regressions.ts";
import * as regressionConsult from "../ember/regressionConsult.ts";
import * as repeats from "../ember/repeats.ts";
import * as repos from "../ember/repos.ts";
import * as reviewPipeline from "../ember/reviewPipeline.ts";
import * as reviews from "../ember/reviews.ts";
import * as rollups from "../ember/rollups.ts";
import * as rules from "../ember/rules.ts";
import * as usage from "../ember/usage.ts";
import * as ci from "../ember/ci.ts";
import * as codeIndex from "../ember/codeIndex.ts";
import * as visual from "../ember/visual.ts";

export const functions = {
  autofix,
  chat,
  checks,
  digests,
  digestEmail,
  endpoints,
  findings,
  gates,
  intent,
  installations,
  llm,
  localReviews,
  mcp,
  outboundWebhooks,
  overview,
  packageAlerts,
  profiles,
  quality,
  regressions,
  regressionConsult,
  repeats,
  repos,
  reviewPipeline,
  reviews,
  rollups,
  rules,
  usage,
  ci,
  codeIndex,
  visual,
};
export { schema, app, http, triggers };
