# Prunae

**Evidence-based, low-noise AI Pull Request reviewer built natively on [Ember](https://github.com/freecorps/ember) and Cloudflare Workers.**

*(Prunae — Latin for "live embers".)*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6.svg)](tsconfig.base.json)

## Why Prunae

- **Staged, durable review pipeline** — Runs on `@freecorps/ember-workflows`: context pack first, at most two thinking calls per part (initial + deterministic parallel lookups → submit-only), non-thinking degraded fallback so files are never dropped, and parallel self-critique verification.
- **Global LLM concurrency & cost ledger** — Uses `@freecorps/ember-workpool` to enforce per-key plan concurrency caps (including OpenDesign Cloud coding plans), reserve priority headroom for `@prunae` chat and thread replies, and track tokens, cache hits, USD, and rolling 5h/7d allowances.
- **Multi-tenant on Cloudflare** — One isolated SQLite Durable Object shard per organization (`org:<key>`), R2 for large diffs/snapshots/traces, Vectorize/AI Search for learned rules and repository context, and real-time WebSocket updates in the dashboard.
- **Zero local runtime / zero subprocesses** — Built 100% for Cloudflare Workers (`workerd`). Clean-room TypeScript codebase under MIT.

## Layout

| Path | Description |
|---|---|
| `apps/api` | Ember backend (`@freecorps/prunae-api`): Durable Objects schema, GitHub webhooks, staged review workflows, LLM workpool, PR chat agent |
| `apps/web` | Reactive web dashboard (`@freecorps/prunae-web`): Vite+, React 19, Tailwind CSS, `@freecorps/ember-react` |
| `packages/core` | Pure TypeScript domain package (`@freecorps/prunae-core`): unified diff parser, finding/verdict schemas, usage & cost calculators |
| `docs/PLAN.md` | Product roadmap, v1/v2 scope, and epic breakdown |
| `docs/ARCHITECTURE.md` | Technical contracts: sharding, R2 blob strategy, staged workflow DAG, workpool lanes |

## Quick Start

Requires **Node >= 24** and **Bun**.

```sh
bun install
bun run check        # codegen, typecheck, lint, unit + workerd tests, web build
bun run dev:api      # local Ember Worker (Miniflare) + live codegen
bun run dev:web      # Vite+ dashboard with same-origin proxy to apps/api
```

## GitHub App

Official bot handle: **`@prunae`** (`https://github.com/apps/prunae` / `prunae[bot]`).

## License

[MIT](LICENSE) — Copyright (c) 2026 FreeCorps.
