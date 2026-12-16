# Prunae

**Evidence-based, low-noise AI Pull Request reviewer built natively on [Ember](https://github.com/freecorps/ember) and Cloudflare Workers.**

*(Prunae — Latin for "live embers".)*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6.svg)](tsconfig.base.json)
[![Live](https://img.shields.io/badge/Live-prunae.dev-F97316.svg)](https://prunae.dev)

## Features

- **Durable Staged Review Pipeline (`@freecorps/ember-workflows`)** — Context pack first (R2-cached snapshots + pure-TS symbol/import/test extractors), at most two thinking calls per part (initial + deterministic parallel lookups → submit-only), stream hedging, single non-thinking (`reasoning_effort: "none"`) degraded fallback so files are never silently dropped, parallel self-critique verification, deduplication/`Also at` grouping, verdict & GitHub Check Runs, plus incremental follow-up reviews with active cancellation on `synchronize`.
- **Zero-Cost Guardrails & Walkthrough** — Deterministic secret-leak scanner on added lines (masked critical findings before any LLM call) and blast-radius Mermaid dependency walkthrough embedded in PR summaries.
- **Workpool Concurrency & OpenDesign Cloud Ledger (`@freecorps/ember-workpool`)** — Per-endpoint plan concurrency caps (OpenDesign Go/Plus/Pro/Max, OpenAI, Anthropic, Cloudflare AI Gateway, Workers AI), dynamic priority headroom reserving slots for `@prunae` chat/thread replies, graceful `400 tier_limit_exceeded` / 429 requeuing, and rolling 5h/7d allowance & USD estimation.
- **Interactive `@prunae` Chat, Thread Evidence & Learning Loop** — Mention `@prunae` in PRs or chat directly in the dashboard (`Ask @prunae` with Vercel AI Elements); whole-fix thread evidence verification before resolving findings; governed learned rules with `@freecorps/ember-audit` trail and relevance-ranked retrieval.
- **Quality Lab** — Automated post-merge peer-recall scoring (proposing positive rules from genuine misses) and paired A/B backtest replays over R2-archived sanitized PR fixtures.
- **Cloudflare-Native Superpowers** — Visual PR Review via Cloudflare Browser Rendering on preview deployments (`deployment_status`), GitHub Git Data API Autofix (`@prunae fix`), Pre-merge OSV + `.prunae.yaml` natural-language checks & Merge Gate, `@freecorps/ember-webhooks` outbound notifications, weekly engineering digests, edge-cached SVG status badges (`GET /badges/:owner/:repo.svg`), R2 trace downloads (`GET /traces/:reviewId`), and an authenticated MCP JSON-RPC 2.0 server (`POST /mcp`).
- **Linear-Inspired Reactive Dashboard (`apps/web`)** — Vite+, React 19, Tailwind CSS v4, shadcn/ui, Vercel AI Elements, Motion (`prefers-reduced-motion` aware), Geist + Geist Mono (`tabular-nums`), `⌘K` command palette, keyboard-first navigation (`G`+key, `j`/`k`), and real-time WebSocket updates via `@freecorps/ember-react`.

## Layout

| Path | Description |
|---|---|
| `packages/core` | Pure TypeScript domain engine (`@freecorps/prunae-core`): unified diff parser, file filter, hunk line-mapper, PR chunker, zero-dep symbol/import extractor, secret scanner, Mermaid walkthrough, grouping/verdict, quality scoring, dependency parser & autofix path guards |
| `apps/api` | Ember `0.11.x` backend (`@freecorps/prunae-api`): 279 functions & 41 tables across `global:main` routing directory and isolated per-org SQLite Durable Objects (`org:<key>`), R2 storage, Workflows, Workpool, Webhooks, Audit & MCP |
| `apps/web` | Reactive web dashboard + Cloudflare Worker same-origin proxy (`@freecorps/prunae-web`): Overview/Onboarding, Live Reviews & Findings, Repositories, Ask `@prunae` Chat, Quality Lab, Learned Rules, Costs & Models, Settings |
| `docs/PLAN.md` | Product specification & roadmap |
| `docs/ARCHITECTURE.md` | Technical contracts: sharding, R2 blob layout, staged workflow DAG, workpool lanes |

## Quick Start

Requires **Node >= 24** and **Bun**.

```sh
bun install
bun run check        # codegen, typecheck, lint, unit + real workerd/R2 tests, web build
bun run dev:api      # local Ember Worker (Miniflare) + live codegen
bun run dev:web      # Vite+ dashboard with same-origin proxy to apps/api
```

## Live & GitHub App

- **Dashboard:** [https://prunae.dev](https://prunae.dev)
- **GitHub App:** **`@prunae`** ([github.com/apps/prunae](https://github.com/apps/prunae) / `prunae[bot]`)
- **MCP Endpoint:** `POST https://prunae.dev/mcp` (JSON-RPC 2.0, Bearer JWT)
- **README Status Badge:** `https://prunae.dev/badges/<owner>/<repo>.svg`

## License

[MIT](LICENSE) — Copyright (c) 2026 FreeCorps.
