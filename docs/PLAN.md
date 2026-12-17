# Prunae — Product Plan & Roadmap

Prunae is FreeCorps' AI Pull Request reviewer, built from the ground up on **Ember** and **Cloudflare Workers**.

## Design Principles

1. **Evidence over noise.** Every finding must cite concrete code and survive an independent verifier before being posted.
   Prefer zero comments over speculative nitpicks.
2. **Bounded time & predictable cost.** Review stages share a bounded queue allowance and run under per-repository time budgets with deterministic context gathering,
   at most two thinking calls per part, non-thinking degraded fallbacks (never silently skipping files), and streaming
   hedging against stalled gateways.
3. **Never starve interactive chat.** LLM concurrency is governed per API key/endpoint via `@freecorps/ember-workpool`
   with reserved headroom so `@prunae` chat and review-thread replies never queue behind large PR reviews.
4. **Cloudflare-native by design.** Sharded SQLite Durable Objects per org, R2 for large payloads, durable Workflows for
   multi-stage reviews, Vectorize/AI Search for learned rules and code memory, and Browser Rendering for visual PR
   verification.
5. **No local execution / no `verify` sandbox in v1.** Everything runs purely in `workerd` via GitHub APIs, R2, and
   LLM APIs. Execution sandboxes (Cloudflare Containers) are explicitly out of scope for v1.

---

## Scope: v1 (Production Replacement)

Everything required to review FreeCorps repositories (starting with `freecorps/ember`, `freecorps/mail`,
`freecorps/brigade`, and `freecorps/prunae`) at equal or better precision, lower latency, and dramatically simpler
operations:

- **Epic 1 — GitHub App Integration & Webhook Routing**
  - WebCrypto RS256 GitHub App JWT + cached installation access tokens
  - Signed webhook ingestion (`installation`, `installation_repositories`, `pull_request`, `issue_comment`,
    `pull_request_review_comment`, `pull_request_review_thread`) with delivery deduplication and `global:main` → `org:<key>` routing
  - GitHub REST/GraphQL client for diffs, file contents, trees, review submission, inline comments, thread resolution,
    check runs, and reactions
- **Epic 2 — Pure-TS Diff Engine & Context Pack**
  - Unified diff parser, lockfile/generated/binary file filter, hunk line-coordinate mapper, and token-budgeted PR
    chunker (`packages/core`)
  - Context Pack builder using GitHub API + R2 snapshot cache: full changed functions, lightweight symbol/caller
    extraction (TS Compiler API for JS/TS + structured extractors for other languages), matching test file discovery,
    and per-directory instruction loading (`AGENTS.md`, `.prunae.yaml`)
- **Epic 3 — LLM Gateway, Workpool Concurrency & Cost Ledger**
  - Unified streaming client supporting OpenAI-compatible endpoints, OpenDesign Cloud, Anthropic, Cloudflare AI Gateway,
    and Workers AI; per-model `reasoning_effort` (`none` for mechanical stages vs. thinking for judgement); stream
    hedging; structured tool-call parsing
  - `@freecorps/ember-workpool` concurrency governor per endpoint/plan with priority lanes (high priority for chat &
    thread replies, normal for review parts & indexing) and graceful `tier_limit_exceeded` / 429 backoff
  - Per-call usage ledger (input, cached, output, reasoning tokens, USD estimate, OpenDesign Cloud plan multipliers and
    rolling 5h/7d allowance meters)
- **Epic 4 — Staged Review Pipeline (`@freecorps/ember-workflows`)**
  - Durable Workflow DAG: `prepare` → parallel `parts` (≤2 thinking calls per part: initial + deterministic parallel
    lookup tools → submit-only; degraded non-thinking fallback on timeout/parse error) + `whole-PR system pass` +
    `security pass` → per-finding investigative verifier (one fresh-context task per draft, bounded lookup rounds,
    verdict-first `submit_verdict`, deterministic keep/severity policy in core) → grouping, deduplication, verdict,
    summary & GitHub check-run
  - Stage deadlines with a shared cutoff for queued work, stage diagnostics (`hedged`, `degraded`, `stage_left_out`), and
    incremental follow-up reviews (only new commits since last reviewed SHA)
- **Epic 5 — Interactive `@prunae` Chat, Thread Evidence & Learning Loop**
  - `@prunae` PR conversation & inline review-thread agent on `@freecorps/ember-agent` with deterministic repo lookup
    tools (`read_file`, `search_repo`, `get_pr_diff`)
  - Thread evidence checker that inspects the **whole PR fix** (not only the commented file) before marking a thread
    resolved or keeping it open
  - Durable finding feedback (reactions + reply classification) and governed learned rules indexed semantically via
    `.vectorIndex()` / `.aiSearchIndex()`
- **Epic 6 — Reactive Web Dashboard (`apps/web`)**
  - Better Auth sign-in (GitHub OAuth + email/password), org switcher, onboarding flow
  - Real-time Reviews & Findings view (live Workflow stage/part progress via WebSocket, finding cards with code context,
    verdict & diagnostics)
  - Settings, LLM Endpoints & Allowance view (OpenDesign Cloud preset & rolling 5h/7d allowance gauge, per-stage model
    assignment, repository config & learned rules editor)

---

## Scope: v2 (Cloudflare Superpowers & Quality Lab)

- **Epic 7 — Quality Lab, Peer Recall & A/B Backtesting**
  - Peer-recall evaluator comparing Prunae findings against peer review bots and post-merge bugfix commits, proposing
    positive learned rules automatically
  - Paired A/B backtest harness over R2-archived PR fixtures with precision/recall/latency/cost scorecards in the
    dashboard
- **Epic 8 — Cloudflare-Native Superpowers**
  - **Visual PR Review** via Cloudflare Browser Rendering (inspect PR preview URLs for layout/console/network regressions)
  - **GitHub API Autofix** (propose committable suggestions or fix commits via GitHub Contents/Git Data API without
    local subprocesses)
  - **Pre-merge Checks & Merge Gate** (natural-language repo rules, breaking-change/migration checks, OSV dependency
    advisory checks)
  - **Digests & Integrations** (`@freecorps/ember-email` weekly digests, `@freecorps/ember-webhooks` outbound events,
    `ember mcp` server for coding agents, optional GitLab/Forgejo providers)
