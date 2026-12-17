import { defineConfig } from "vitest/config";

// The eval runs under Bun/Node, not workerd: its tests use the node environment and never touch the network.
export default defineConfig({
  // Workspace packages resolve to their TypeScript sources (see vitest.shared.mjs).
  resolve: { conditions: ["@freecorps/ember-source"] },
  test: { root: import.meta.dirname, include: ["test/**/*.test.ts"], environment: "node", testTimeout: 60_000 },
});
