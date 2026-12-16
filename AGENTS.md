# Agent instructions — freecorps/prunae

Evidence-based AI Pull Request reviewer built natively on [Ember](https://github.com/freecorps/ember) and Cloudflare
Workers. **MIT License, 100% original FreeCorps codebase.**

Read `docs/PLAN.md` and `docs/ARCHITECTURE.md` before starting any epic or issue.

## Clean-room rule

Prunae is an independent, clean-room TypeScript implementation. Do **not** copy code, prompts, templates, or UI
components from third-party reviewers or legacy repositories. Implement all parsers, prompts, pipeline stages, and UI
components freshly using Ember and FreeCorps conventions.

## Layout

| Path | Package | Responsibility |
|---|---|---|
| `packages/core` | `@freecorps/prunae-core` | Pure, runtime-agnostic TypeScript: unified diff parser, file filters, PR chunking, finding/verdict/grouping logic, token & OpenDesign cost math. Zero `node:*` or Cloudflare-only imports. |
| `apps/api` | `@freecorps/prunae-api` | Ember `0.11.x` backend: schema, `global:main` webhook directory, per-org shard functions, GitHub App auth & API client, LLM gateway, `@freecorps/ember-workflows` staged pipeline, `@freecorps/ember-workpool` concurrency governor, `@freecorps/ember-agent` PR chat. |
| `apps/web` | `@freecorps/prunae-web` | Reactive dashboard: Vite+ (`vp`), React 19, Tailwind CSS, Better Auth client, `@freecorps/ember-react`. Must remain same-origin with `apps/api`. |

## Stack & Ember conventions

- **Backend = Ember (`@freecorps/ember-*` `^0.11.0`).** Use Ember's SQLite Durable Objects, R2 files, Workflows,
  Workpool, Agent, Webhooks, Audit, and Auth components. Never introduce external databases, Redis, or separate queue
  services.
- **No subprocesses or native binaries.** Everything in `apps/api` and `packages/core` must run in Cloudflare `workerd`
  (WebCrypto, `fetch`, Web Streams, pure JS/TS). Never rely on `child_process`, local `git` CLI, or native `tree-sitter`
  C bindings.
- **Large payloads go to R2 (never DO SQLite).** Store raw diffs, repository file snapshots, full LLM request/response
  traces, and large evidence bundles in R2 (`EMBER_FILES` / Ember files). Durable Object rows hold metadata, keys,
  findings, and indexed columns only.
- **Global directory vs. tenant shards:**
  - Unauthenticated GitHub webhooks resolve `githubInstallationId` / `owner/repo` on `global:main` (`installations`,
    `repoDirectory`, `webhookDeliveries`), then dispatch all tenant work into `org:<orgShardKey>`.
  - Tenant data (`repositories`, `llmEndpoints`, `reviews`, `reviewParts`, `findings`, `learnedRules`, `usageLedger`)
    never lives on `global:main`.
- **Ember generated types:** `apps/api/ember/*.ts` must import builders, `components`, and context types from
  `./_generated/server` and typed function references from `./_generated/api`. Never cast string function names as
  `any`. `_generated/` is gitignored; run `bun run --filter '@freecorps/prunae-api' codegen` after changing function
  signatures.
- **Strict TypeScript:** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`.
  Always omit optional object properties instead of passing `undefined`.

## Verification commands

Before opening or updating a PR, run from the repository root:

```sh
bun run check
```

This runs:
1. `bun run typecheck` (`packages/core`, `apps/api` with `ember codegen`, `apps/web`)
2. `bun run lint` (`vp check` on `apps/web`)
3. `bun run test` (`packages/core` Vitest, `apps/api` real `workerd`/Miniflare Vitest, `apps/web` happy-dom Vitest)
4. `bun run build:web` (`vp build`)

## Security rules

- Never log, commit, or return raw API keys, GitHub App private keys, installation tokens, or webhook secrets.
- Always verify GitHub webhooks with constant-time WebCrypto HMAC-SHA256 (`src/github/signature.ts`) before parsing or
  acting on payloads.
- Always deduplicate webhooks by `X-GitHub-Delivery` (`webhookDeliveries`).
- Redact credentials and secrets before persisting LLM traces or posting comments to GitHub.
