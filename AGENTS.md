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
  C bindings. The one exception is the offline eval under `apps/api/eval/` (Bun/Node tooling, never bundled into the
  Worker; see `docs/EVAL.md`), which may shell out to `gh` and `git`.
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

## Web UI & Design Engineering (`apps/web`)

- **Aesthetic:** Linear-inspired high-craft precision UI — dark mode first (with clean light mode), crisp monochrome
  surface hierarchy, 1px hairline borders, Geist + Geist Mono with `tabular-nums` for tokens/costs/durations, subtle
  warm ember accents (`--ember`), keyboard-first navigation (`cmdk` command palette, shortcuts), restrained tactile
  micro-interactions.
- **Component kit:**
  - `apps/web/src/components/ui/` — shadcn/ui (`new-york` style, Radix UI, Tailwind v4, `sonner`, `cmdk`). Add new
    primitives with `bunx shadcn@latest add <name> -y` (move from `apps/web/@/components/ui` into `src/components/ui`
    if the CLI creates a literal `@/` folder).
  - `apps/web/src/components/ai-elements/` — Vercel AI Elements (`shimmer`, `reasoning`, `chain-of-thought`, `tool`,
    `code-block`, `conversation`, `message`, `sources`, `suggestion`, `task`) ready to customize for live PR review
    stages, reasoning traces, tool lookups, diff evidence, and `@prunae` chat.
  - `motion` (`motion/react`) for spring/layout transitions, `@number-flow/react` for live numbers, and plain SVG/CSS
    bars for charts (add `recharts` back only when a chart genuinely needs axes and tooltips). Split views use
    shadcn `Resizable`; mobile detail surfaces use the vaul `Drawer`.
- **Installed skills (`.claude/skills/`):** Emil Kowalski's design-engineering & animation skills (`emil-design-eng`,
  `animate`, `choreograph`, `review-animations`, `animation-performance`, `animation-vocabulary`, `ask-sonner`,
  `break-ui`, `find-animation-opportunities`, `gestures`, `improve-animations`, `pick-ui-library`, `prototype`,
  `remove-animations`). Read and apply `emil-design-eng`, `animate`, and `animation-performance` before building or
  polishing UI views — animations must feel purposeful, crisp (<250ms UI transitions, compositor-only properties), and
  respect `prefers-reduced-motion`.

## Worktrees

Each checkout runs `ember dev` and Vite on its own ports with its own `apps/api/.ember` state. A worktree not created by
`bun run worktree:create` (T3 Code, Claude Code, Codex, `git worktree add`) needs `bun run worktree:setup` once, or
`bun run dev` refuses to start. Use `bun run dev` (or `dev:api` / `dev:web`), never `ember dev` / `vp dev` directly: they
would take the main checkout's ports. Details in `docs/WORKTREES.md`.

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

## Pull requests

When you finish a task that changes files in this repository, do this without waiting to be asked:

1. Run `bun run check` and fix what fails.
2. Commit on a dedicated branch (never `main`) and open a PR against `main` with T3 Code's `pull_request_create`.
3. Call `watch_pull_request` with `until: "merged"` and end the turn.
4. When woken, fix CI failures and conflicts, address review comments, push, and reply to the reviewers.
5. Never merge or enable auto-merge without explicit authorization from the user.

Subagents and delegated children skip this section unless their brief says otherwise; the parent thread owns the PR.

## Security rules

- Never log, commit, or return raw API keys, GitHub App private keys, installation tokens, or webhook secrets.
- Always verify GitHub webhooks with constant-time WebCrypto HMAC-SHA256 (`src/github/signature.ts`) before parsing or
  acting on payloads.
- Always deduplicate webhooks by `X-GitHub-Delivery` (`webhookDeliveries`).
- Redact credentials and secrets before persisting LLM traces or posting comments to GitHub.
