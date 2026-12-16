// @freecorps/ember-* come from npm (their "exports" point to dist/). Workspace packages like
// @freecorps/prunae-core expose a source export condition so apps/api tests run without a build step.
export const SOURCE_CONDITION = "@freecorps/ember-source";

/** For configs using @cloudflare/vitest-plugin. */
export const workerdSourceResolve = {
  resolve: { conditions: [SOURCE_CONDITION] },
  ssr: {
    resolve: {
      conditions: [SOURCE_CONDITION, "workerd", "worker", "module", "browser", "development|production"],
    },
  },
};
