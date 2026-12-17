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
  │      │     Turn 1 (hedged; thinking unless the model profile turns it off for open-ended turns):
  │      │       prompt + context pack + lookup tools + submit_review
  │      │     If lookup tools requested -> execute lookups in parallel -> Turn 2 (submit_review only)
  │      │     If timeout/error/length/unparseable -> 1 degraded non-thinking call (reasoning_effort: "none")
  │      ├── whole-PR system pass (when parts >= 2)  ─┐ on failure: 1 fast non-thinking pass,
  │      └── security pass                            ─┘ left out only when that fails too
  │
  ├──► evidence gates (deterministic, no LLM; ember/gates.ts)
  │      thread sync → quote re-anchor → unchanged code → hedging → rejected memory → absence claims
  │
  ├──► [after parts complete, parallel batches sharing one deadline]
  │      └── self-critique batches (grade each draft finding: proven | likely | unverified | dismissed)
  │            a batch that fails, times out or answers unparseably is retried one draft at a time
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
  and critique batches get at most two minutes each. A non-thinking stream idle for 25 seconds is aborted; a
  thinking stream gets 90 seconds, because some gateways forward no reasoning deltas.
- Side passes keep the same fallback reserve as a thinking turn, so a failed side pass can still run its fast
  non-thinking pass before the parts deadline.
- A thinking call that has not emitted a first stream event within `hedgeAfterSeconds` fires a hedged duplicate; first
  stream wins and the sibling is aborted via `AbortController`.
- A part is **never** retried from scratch on deadline expiry; it falls back once to a fast non-thinking call so files
  are not silently dropped. Only if that fallback also fails are its files listed as skipped and the verdict becomes
  `partial`.

### Structured Output Contract
Every stage that expects a tool call (parts, side passes, self-critique, checks, chat verification) reads the
completion through `src/llm/structured.ts`. Providers that ignore `tool_choice`, stream calls as text, or spend
the output cap on reasoning can't turn a failed answer into "nothing to report":
- **Accepted answers**, most trusted first: a proper tool call; DSML or DeepSeek-native tool markup in the text;
  a JSON object in the text (fenced or bare, with prose around it); and markup inside the reasoning when the answer
  is empty. Almost-JSON arguments are fixed deterministically (`src/llm/jsonRepair.ts`). That covers unescaped
  quotes or raw newlines in strings and prose after the object. A tail cut off by the cap loses its incomplete
  last record, and the part then counts as degraded.
- **One repair call.** Answer text that holds no usable call gets one cheap non-thinking call. It converts that
  text into the tool call, using the degraded model and a named `tool_choice`. It may answer `inconclusive`.
  Reasoning alone is never converted: notes without a conclusion would come back as a falsely clean result.
- **`length` is never empty.** `finish_reason: "length"` is a miss of its own. So is an answer with no content
  and no call that spent the whole cap, even when the provider reports `null`. The stage falls back without
  thinking; it never repairs.
- **Model-aware caps.** In the model profile (`src/llm/presets.ts`), `thinkingReserveTokens` raises a thinking
  call's `max_tokens` where reasoning counts against it. `maxOutputTokens` clamps the result.
  `openEndedThinking: false` runs parts and side passes without thinking. DeepSeek reasons until any cap on
  open-ended review prompts. The `openEndedThinking` runtime flag opts back in. Closed questions keep their
  configured reasoning: self-critique, verification and checks. `critiqueBatchSize` sets the drafts per critique
  call when the deployment sets none.
- **Self-critique retries.** A batch with no grade is retried one draft at a time while the critique deadline
  allows. A retry runs without thinking when the batch ran out of tokens or time, or was already a single draft.
  Serious drafts that still have no grade are withheld from inline comments. These are high or critical drafts
  with confidence of at least 0.7. They are listed under "Needs a human look" in the summary, and the review never
  approves.
- **Diagnostics.** Fallback reasons are counted per stage (`3 degraded (2 length, 1 no tool call)`). The counts go
  to the review body's diagnostics and to `trace.json` (`diagnostics.fallbacks`).
- **Summary coherence.** Part summaries describe what the change does and where its risk lies. Sentences that
  assert a defect are dropped before the walkthrough is published (`src/review/summary.ts`). Every defect Prunae
  stands behind is a posted finding.
- **Posting boundary.** Every GitHub adapter is wrapped by `guardOutbound` (`src/github/outbound.ts`). Review
  bodies, inline comments, replies, issue comments and check-run output lose raw tool markup before posting.
  Markup quoted in code is kept.

### Evidence Gates
Between drafting and self-critique, every draft passes deterministic gates (`@freecorps/prunae-core`
`runEvidenceGates`, wired in `ember/gates.ts`). A gate only removes a draft on positive evidence; missing inputs keep it.
Each draft gets one outcome, stored on its finding row (`gateOutcome`, `gateDetail`) and in
`traces/<org>/<reviewId>/gates.json`; dropped drafts become `dismissed` and never reach critique.
- **Quote** (`gates.quote`). `submit_review` requires a verbatim `quote` of the head-side code. Matching tolerates
  indentation, whitespace runs, CRLF, copied diff markers and line-number gutters, a line cut short with `…`, and a
  `…` line standing for skipped lines. Found: `line`/`endLine` move to the occurrence nearest the model's line
  (`reanchored`). Found nowhere: `quote_not_found`. No quote (older drafts): kept, `unanchored`, so verification can be
  stricter.
- **Change.** A quoted range with no added line or deletion point within three lines is `unchanged_code`, except for
  security findings.
- **Hedging** (`gates.hedging`). A phrase table (`HEDGING_PHRASES`, English and Portuguese) marks requests,
  speculation, questions, test/doc asks and style preferences. Imperatives ("Verify that…") and questions count only
  at the start of the title or of a clause. The draft is dropped only when no clause without a hedge states a concrete
  failure (`CONCRETE_FAILURE_PATTERNS`). Security findings are exempt.
- **Rejected memory** (`gates.rejected_memory`). Dismissals, `-1` reactions, `@prunae ignore` and disputing replies
  store a fingerprint (`rejectedFindings`): normalized path, enclosing symbol (`symbols.ts`), category and stemmed
  title tokens. Same PR: Jaccard ≥ 0.5 with a compatible symbol. Other PRs: ≥ 0.8 with the same symbol, never for
  security or data-loss.
- **Absence claims.** "`x` does not exist / is not exported / is not imported", a missing module or file: checked
  against the head tree and files (declarations, export lists, `export *` re-exports, CommonJS, imports, package.json
  dependencies and workspace names) through the R2 snapshot cache, with a bounded scan. Found: `absence_refuted`,
  with `path:line` as evidence.
- **Thread state.** Resolving a Prunae review thread on GitHub (`pull_request_review_thread`, or seen when the gate
  step lists the PR's threads) marks its findings `resolved` (`resolvedVia: "github_thread"`), so later rounds stop
  carrying them and the check stops counting them. When nothing is left open, the latest review's check run turns
  `success` (`neutral` for a partial review); unresolving reopens the finding and fails the check again.

The review diagnostics carry one line of counts per reason. The gate step never fails a review: on an error or after
30 seconds, the remaining drafts go to critique untouched and a notice says why.

### Incremental Scope
A follow-up round reviews only the commits since the last reviewed head when that head is an ancestor of the new
one. It reviews the full PR diff when the previous round was incomplete and records why
(`incrementalFallback: "prior_incomplete"` plus a detail). A round is incomplete when its verdict was `partial`,
parts degraded or failed, critique batches ended without grades, drafts were withheld, or its trace is missing.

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
