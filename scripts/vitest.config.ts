import { defineConfig } from "vitest/config";

// Repository tooling (worktrees) runs under Bun/Node; only the tests of `processes.ts` spawn processes.
export default defineConfig({
  test: { root: import.meta.dirname, include: ["**/test/**/*.test.ts"], environment: "node" },
});
