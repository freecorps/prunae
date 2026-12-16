// Wires Ember modules for `createEmberWorker` in tests (`ember deploy` generates the equivalent entry).
import schema from "../ember/schema.ts";
import app from "../ember/ember.config.ts";
import http from "../ember/http.ts";
import * as chat from "../ember/chat.ts";
import * as endpoints from "../ember/endpoints.ts";
import * as findings from "../ember/findings.ts";
import * as installations from "../ember/installations.ts";
import * as llm from "../ember/llm.ts";
import * as quality from "../ember/quality.ts";
import * as repos from "../ember/repos.ts";
import * as reviewPipeline from "../ember/reviewPipeline.ts";
import * as reviews from "../ember/reviews.ts";
import * as rules from "../ember/rules.ts";
import * as usage from "../ember/usage.ts";

export const functions = { chat, endpoints, findings, installations, llm, quality, repos, reviewPipeline, reviews, rules, usage };
export { schema, app, http };
