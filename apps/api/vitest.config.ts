import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";
import { workerdSourceResolve } from "../../vitest.shared.mjs";

export default defineConfig({
  ...workerdSourceResolve,
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.test.jsonc" },
      miniflare: {
        bindings: {
          EMBER_ADMIN_TOKEN: "admin-secret",
          EMBER_PROJECT: "prunae",
          EMBER_ENV: "test",
          EMBER_PUBLIC_URL: "https://prunae.test",
          // Vector indexes live in the shard's SQLite, with hashed words for embeddings (as `ember dev` without a remote AI).
          EMBER_AI_INDEXES: "local",
          ROUTERPLUS_API_KEY: "routerplus-test-only",
          GITHUB_APP_ID: "12345",
          DASHBOARD_URL: "https://dashboard.test",
          DIGEST_FROM: "Prunae <digest@prunae.test>",
          GITHUB_WEBHOOK_SECRET: "whsec_test_prunae",
        },
      },
    }),
  ],
  // eval/ runs under Node (its own config: eval/vitest.config.ts), never in workerd.
  test: { testTimeout: 20_000, hookTimeout: 20_000, fileParallelism: false, exclude: [...configDefaults.exclude, "eval/**"] },
});
