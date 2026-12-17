# Prunae — Technical Architecture

## 1. Runtime & Sharding Topology

Prunae runs on **Ember (`0.11.x`)** over Cloudflare Workers + SQLite Durable Objects + R2 + Queues.

```text
GitHub Webhook ──► Worker HTTP (/webhooks/github)
                     │ 1. Verify HMAC-SHA256 (WebCrypto, constant-time)
                     │ 2. Dedupe X-GitHub-Delivery on global:main
                     │ 3. Resolve installationId / owner/repo -> org:<key>
                     ▼
              Org Shard DO (org:<key>)
                ├── SQLite tables: repositories, llmEndpoints, reviews,
                │                  reviewParts, findings, learnedRules, usageLedger
                ├── @freecorps/ember-workflows  ──► reviewPipeline (durable DAG)
                ├── @freecorps/ember-workpool   ──► llmPool (priority + concurrency cap)
                │                               ──► githubPool (API rate-limit pacing)
                ├── @freecorps/ember-agent      ──► @prunae PR chat & thread replies
                ├── @freecorps/ember-webhooks   ──► outbound notifications
                └── @freecorps/ember-audit      ──► config & governance audit trail
                     │
                     ▼
                  R2 Bucket (EMBER_FILES)
                    ├── diffs/<org>/<repo>/<pr>/<sha>.diff
                    ├── snapshots/<org>/<repo>/<sha>/<path>
                    ├── traces/<org>/<reviewId>/<stage>.json
                    └── fixtures/<org>/<fixtureId>/...
```

### Why `global:main` is strictly a thin directory
Unauthenticated GitHub webhooks carry no user JWT (and Ember's global directory feature is tracked in
`freecorps/ember#248`). Keeping `installations`, `repoDirectory`, and `webhookDeliveries` on `global:main` gives O(1)
indexed lookup from `installationId` or `owner/repo` to `org:<key>`, while keeping 100% of tenant data and review
compute isolated inside each organization's shard.

### Why large blobs always live in R2
SQLite Durable Objects have a 10 GB shard ceiling and row read/write cost proportional to payload size (and automatic
`v.blob()` offloading is tracked in `freecorps/ember#244`). Prunae enforces a strict rule from day one:
- **DO SQLite:** metadata, status, structured findings, rules, usage ledger, R2 keys.
- **R2 (`EMBER_FILES`):** raw unified diffs, fetched source files, context packs, full LLM prompts/responses, backtest
  fixtures.

---

## 2. Staged Review Workflow (`@freecorps/ember-workflows`)

Each PR review is driven by a durable Workflow (`ember/reviews.ts:runReview`) so individual LLM/GitHub failures retry
or degrade cleanly without losing completed work, and every stage transition streams live to the dashboard:

```text
prepare (fetch diff + PR metadata + store diff in R2 + filter/chunk into parts + build Context Packs)
  │
  ├──► [parallel, bounded by 90% of the stage budget]
  │      ├── part 1..N:
  │      │     Turn 1 (thinking, hedged): prompt + context pack + lookup tools + submit_review
  │      │     If lookup tools requested -> execute lookups in parallel -> Turn 2 (submit_review only)
  │      │     If timeout/error/unparseable -> 1 degraded non-thinking call (reasoning_effort: "none")
  │      ├── whole-PR system pass (when parts >= 2)
  │      └── security pass
  │
  ├──► [after parts complete, parallel batches sharing one deadline]
  │      └── self-critique batches (grade each draft finding: proven | likely | unverified | dismissed)
  │
  └──► publish (dedupe, group repeated findings, compute verdict, post GitHub review + check-run, write trace to R2)
```

### Budget & Degradation Contract
- The review profile's `budget.time_seconds` (org defaults, the Repositories view, or `.prunae.yaml` when the org
  allows it; see `docs/CONFIG.md`) sets the budget. The default is 300 seconds per stage.
- Each part, side pass and critique stage starts its clock on admission to the review lane. All model work shares
  a cutoff of the repository budget plus ten minutes from enqueue. Preparation, queue delays and preceding stages
  count against that grace period. Turns, retries and critique batches never restart the stage clock.
- Parts and side passes get 90% of the stage budget. Each part reserves 30 seconds for fallback, leaving up to
  four minutes of analysis by default. A thinking turn or side pass gets at most five minutes. Fallback calls
  and critique batches get at most two minutes each. A stream idle for 25 seconds is aborted.
- A thinking call that has not emitted a first stream event within `hedgeAfterSeconds` fires a hedged duplicate; first
  stream wins and the sibling is aborted via `AbortController`.
- A part is **never** retried from scratch on deadline expiry; it falls back once to a fast non-thinking call so files
  are not silently dropped. Only if that fallback also fails are its files listed as skipped and the verdict becomes
  `partial`.

---

## 3. LLM Workpool & Concurrency Governance

Every outbound LLM call enters `components.llmPool` (`@freecorps/ember-workpool`) keyed by endpoint:
- **Concurrency cap:** derived from the endpoint's plan (e.g., OpenDesign Go=10, Plus=20, Pro=30, Max=50) or explicit
  override.
- **Priority lanes:**
  - Priority `10`: `@prunae` chat & inline thread replies (uses reserved `headroomSlots`, default 2).
  - Priority `5`: Staged review parts & self-critique.
  - Priority `1`: Background indexing, walkthroughs, rule extraction, backtests.
- **Refusal handling:** `400 tier_limit_exceeded` or `429` releases the slot immediately, applies adaptive backoff, and
  retries without counting as a schema/format failure.
- **Reasoning policy:** Mechanical stages (walkthrough, file summary, rule extraction, classification) send
  `reasoning_effort: "none"` (or the provider's non-thinking flag) so tokens are spent on actual bug judgement.

---

## 4. Context Pack Without Native `tree-sitter`

Because `workerd` does not run native C extensions or subprocesses, Prunae builds high-signal context purely in JS/TS:
1. **GitHub API + R2 snapshot cache:** Fetches touched head/base files and repo tree once per `(repo, headSha)` and
   caches files in R2 so lookups across parts and critique batches never repeat GitHub calls.
2. **Enclosing scope & symbol extraction:**
   - Pure-TS, zero-dependency lexer + structural brace/indentation extractors in `packages/core/src/symbols.ts`
     supporting TypeScript/JavaScript/TSX, Python, Go, Rust, and Java (keeps the Cloudflare Worker bundle tiny while
     preserving exact line numbers and extracting 1 MB files in ~100 ms).
3. **Related tests & instructions:** Automatically locates sibling/mirror test files not touched by the PR and loads
   hierarchical instruction files (`AGENTS.md`, `.prunae.yaml`, per-directory `REVIEW.md`).
4. **Semantic memory (v1/v2):** Learned rules and indexed repository summaries are queried via Ember's `.vectorIndex()`
   (Cloudflare Vectorize) and `.aiSearchIndex()`.
