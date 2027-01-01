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
- **Cloudflare-Native Superpowers** — Visual PR Review via Cloudflare Browser Rendering on preview deployments (`deployment_status`), GitHub Git Data API Autofix (`@prunae fix`), Pre-merge OSV + `.prunae.yaml` natural-language checks & Merge Gate, `@freecorps/ember-webhooks` outbound notifications, weekly engineering digests (webhook, and email for members who turn it on), edge-cached SVG status badges (`GET /badges/:owner/:repo.svg`), R2 trace downloads (`GET /traces/:reviewId`), and an authenticated MCP JSON-RPC 2.0 server (`POST /mcp`).
- **Linear-Inspired Reactive Dashboard (`apps/web`)** — Vite+, React 19, Tailwind CSS v4, shadcn/ui, Vercel AI Elements, Motion (`prefers-reduced-motion` aware), Geist + Geist Mono (`tabular-nums`), `⌘K` command palette, keyboard-first navigation (`G`+key, `j`/`k`), and real-time WebSocket updates via `@freecorps/ember-react`.

## Layout

| Path | Description |
|---|---|
| `packages/core` | Pure TypeScript domain engine (`@freecorps/prunae-core`): unified diff parser, file filter, hunk line-mapper, PR chunker, zero-dep symbol/import extractor, secret scanner, Mermaid walkthrough, grouping/verdict, quality scoring, dependency parser & autofix path guards |
| `apps/api` | Ember `0.14.x` backend (`@freecorps/prunae-api`): Functions and tables across `global:main` routing directory and isolated per-org SQLite Durable Objects (`org:<key>`), R2 storage, Workflows, Workpool, Webhooks, Audit & MCP |
| `apps/web` | Reactive web dashboard + Cloudflare Worker same-origin proxy (`@freecorps/prunae-web`): Overview/Onboarding, Live Reviews & Findings, Repositories, Ask `@prunae` Chat, Quality Lab, Learned Rules, Costs & Models, Settings |
| `packages/cli` | `prunae review` (`@freecorps/prunae-cli`): sends local changes for a private review before a push |
| `docs/PLAN.md` | Product specification & roadmap |
| `docs/ARCHITECTURE.md` | Technical contracts: sharding, R2 blob layout, staged workflow DAG, workpool lanes |
| `docs/CONFIG.md` | Review configuration: levels, org/repository/`.prunae.yaml` precedence, every key, the cost guard |
| `docs/WORKTREES.md` | Parallel checkouts: per-worktree ports and Ember state, T3 Code / Codex actions |

## Quick Start

Requires **Node >= 24** and **Bun**.

```sh
bun install
bun run check        # codegen, typecheck, lint, unit + real workerd/R2 tests, web build
bun run dev          # local Ember Worker (Miniflare) + Vite+ dashboard with same-origin proxy to it
bun run dev:api      # only the Ember Worker
bun run dev:web      # only the dashboard
```

Every git worktree gets its own ports and Ember dev state: `bun run worktree:create <name>`, or
`bun run worktree:setup` inside a worktree made by T3 Code, Claude Code, Codex or `git worktree add`. See
[docs/WORKTREES.md](docs/WORKTREES.md).

## Live & GitHub App

- **Dashboard:** [https://prunae.dev](https://prunae.dev)
- **GitHub App:** **`@prunae`** ([github.com/apps/prunae](https://github.com/apps/prunae) / `prunae[bot]`)
- **MCP Endpoint:** `POST https://prunae.dev/mcp` (JSON-RPC 2.0, Bearer JWT)
- **Local Reviews:** `POST https://prunae.dev/local-reviews/<owner>/<repo>` or the `prunae review` command (off by default; see [docs/CONFIG.md](docs/CONFIG.md#local-reviews-pilot))
- **README Status Badge:** `https://prunae.dev/badges/<owner>/<repo>.svg`

## RouterPlus Pass

Store the key in the API Worker's secrets. From `apps/api`, run `bun run ember env set ROUTERPLUS_API_KEY --env prod`
and paste the key at the hidden prompt. For local development, use the worktree's `apps/api/.dev.vars`.
In **Costs & Models → Add endpoint**, choose **RouterPlus**, select the purchased plan, and keep the secret name.
Enable **Use for organization reviews and verification** to route both roles on save. Existing repository endpoint
overrides still take precedence for review generation. Onboarding selects both roles by default, even if another
provider is already configured. Use separate endpoints for RouterPlus and other providers to keep their usage
histories independent. Alternatively, choose this endpoint as the fallback on an
existing OpenDesign endpoint. Adding a preset does not purchase a plan.

| Plan | Concurrent calls | Requests/min | Tokens/min | Monthly usage at list price |
| --- | ---: | ---: | ---: | ---: |
| Pass | 5 | 60 | 6M | $125 |
| Pass Plus | 10 | 120 | 12M | $260 |
| Pass Max | 20 | 300 | 30M | $1,500 |

The preset pins every request to `deepseek/deepseek-v4.1-flash-1214`, including fallback calls. Use a key eligible
for the Pass without a routing policy. Prunae enforces concurrency per endpoint and responds to provider rate limits.
The gauge estimates usage from this endpoint's token ledger at peak rates. Enter the subscription start date for
monthly cycles (UTC) or leave it blank for the last 30 days. Other keys, first-day restrictions and upgrade credits
can change the actual balance. [RouterPlus billing](https://app.routerplus.com/docs/pricing) lets you disable
pay-as-you-go if you want requests to stop when the Pass runs out.

## Reviewing on GitHub

Review behaviour (level `quiet` / `balanced` / `thorough`, models, budget, inline comment volume, severity floor, nits,
verification bars, side passes, ignored paths, incremental follow-ups, instructions) is configured in org defaults,
per repository, and in the `review:` section of `.prunae.yaml`. See [docs/CONFIG.md](docs/CONFIG.md).

`prunae/review` fails while a published finding remains open, including one carried from an earlier round. Resolving a finding's review thread on GitHub closes it; subscribe the GitHub App to **Pull request review thread** events so the check updates at once (otherwise the next round picks it up). A complete clean review succeeds. Incomplete reviews without findings and canceled runs stay neutral. Making this check required also blocks merges on low-severity findings. Repository policies use a separate `prunae/checks` gate. Approval also depends on the current revision and required checks.

Use `@prunae review-rest` to retry missing files on the same revision. When the remaining scope cannot be established, Prunae requests the full diff. Findings that needed a human look stay listed, and the review stays partial, until a full review. Use `@prunae review` for a fresh review.

### Comment commands

Use `@prunae ignore` to mute automatic reviews of a pull request, or to dismiss a finding inside its thread, and `@prunae resume` to unmute it. Both need write access to the repository, also for the pull request's author; when GitHub cannot confirm it, nothing changes. Anyone can argue with a finding in its thread, but only a reply from someone with write access can dismiss it.

`@prunae fix` suggests a patch for a finding, and `@prunae fix branch` (write access) commits it to a separate branch, keeping the file's line endings, byte order mark and mode. When the pull request moved since the finding was posted, Prunae first locates the original lines again and refuses if it cannot do so with certainty. If a fix cannot be posted or prepared, it says so where you asked.

A renamed or transferred repository keeps its settings and history. Subscribe the GitHub App to **Repository** events so the new name applies at once; otherwise it applies with the repository's next event.

## Quality Lab

Single call is the default comparison mode. Staged replay runs review parts, applicable side passes, criticism and publication planning without writing to GitHub. It can only consult the archived snapshot subset. Each staged arm stops starting calls at 12 calls or US$1 estimated per fixture, whichever comes first. A call can exceed the estimate. Failed attempts contribute known cost but do not count toward paired accuracy.

Merged PRs targeting the default branch can nominate a past review by including a standalone `Fixes: <40-character merge SHA>`, `Hotfix: <SHA>` or `This reverts commit <SHA>.` in their body. Subscribe the GitHub App to **Push** to also recognize those lines in default-branch commits. The collector checks the last 100 commits of a delivery and accepts up to 10 links. Only full reviews of the exact merged head recorded since rollout qualify.

The org-scoped `quality:listCorrections` query lists pending candidates. Check the two commits before calling `quality:archiveCorrection` with `reviewId` and a nonempty `groundTruth` array of confirmed findings (path, added line, title). Use `quality:dismissCorrection` with `reviewId` for unrelated or operational rollbacks. Candidates alone never affect scores, rules or default backtests. With regression memory on, the Quality Lab's Regressions tab lists them too, to record what the correction protects against (`docs/CONFIG.md`).

## License

[MIT](LICENSE) — Copyright (c) 2026 FreeCorps.
