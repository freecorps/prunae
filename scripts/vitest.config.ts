import { defineConfig } from "vitest/config";

// Repository tooling (worktrees) runs under Bun/Node; its tests are pure and never spawn processes.
export default defineConfig({
  test: { root: import.meta.dirname, include: ["**/test/**/*.test.ts"], environment: "node" },
});
