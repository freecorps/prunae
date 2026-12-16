// Wires Ember modules for `createEmberWorker` in tests (`ember deploy` generates the equivalent entry).
import schema from "../ember/schema.ts";
import app from "../ember/ember.config.ts";
import http from "../ember/http.ts";
import * as installations from "../ember/installations.ts";
import * as repos from "../ember/repos.ts";
import * as reviewPipeline from "../ember/reviewPipeline.ts";
import * as reviews from "../ember/reviews.ts";

export const functions = { installations, repos, reviewPipeline, reviews };
export { schema, app, http };
