import { defineApp, v } from "@freecorps/ember-server";
import { email } from "@freecorps/ember-email";
import { workflows } from "@freecorps/ember-workflows";
import { workpool } from "@freecorps/ember-workpool";
import { agent } from "@freecorps/ember-agent";
import { webhooks } from "@freecorps/ember-webhooks";
import { audit } from "@freecorps/ember-audit";
import { admitShard } from "../src/auth/admitShard.ts";

export default defineApp({
  admitShard,
  env: {
    GITHUB_APP_ID: v.optional(v.string()),
    GITHUB_APP_PRIVATE_KEY: v.optional(v.string()),
    GITHUB_WEBHOOK_SECRET: v.optional(v.string()),
    OPENAI_API_KEY: v.optional(v.string()),
    ANTHROPIC_API_KEY: v.optional(v.string()),
    ROUTERPLUS_API_KEY: v.optional(v.string()),
    OPENDESIGN_API_KEY: v.optional(v.string()),
    // Visual PR review (Cloudflare Browser Rendering REST API + optional Workers AI vision pass).
    CLOUDFLARE_ACCOUNT_ID: v.optional(v.string()),
    CLOUDFLARE_API_TOKEN: v.optional(v.string()),
    // Dashboard sign-in with GitHub (Better Auth social provider; off unless both are set).
    GITHUB_OAUTH_CLIENT_ID: v.optional(v.string()),
    GITHUB_OAUTH_CLIENT_SECRET: v.optional(v.string()),
    // Set DISABLE_SIGNUP=true to lock new user registrations; optional SIGNUP_ALLOWED_EMAILS="you@x.com,@company.com".
    DISABLE_SIGNUP: v.optional(v.string()),
    SIGNUP_ALLOWED_EMAILS: v.optional(v.string()),
    // Sender of the weekly digest, e.g. "Prunae <digest@example.com>", on a domain enabled in Cloudflare Email Service.
    // Without it nobody can turn the emails on.
    DIGEST_FROM: v.optional(v.string()),
    // Where the dashboard is, for links in emails, e.g. "https://prunae.example.com".
    DASHBOARD_URL: v.optional(v.string()),
  },
  publicEnv: ["DIGEST_FROM"],
})
  .use(workflows)
  .use(workpool, { name: "llmPool" })
  .use(workpool, { name: "githubPool" })
  .use(agent, { config: { workersAi: false } })
  .use(webhooks)
  .use(email)
  .use(audit, { config: { retainDays: 90 } });
