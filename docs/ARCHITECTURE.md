# Prunae — Technical Architecture

## 1. Runtime & Sharding Topology

Prunae runs on **Ember (`0.14.x`)** over Cloudflare Workers + SQLite Durable Objects + R2 + Queues.

```text
GitHub Webhook ──► Worker HTTP (/webhooks/github)
                     │ 1. Verify HMAC-SHA256 (WebCrypto, constant-time)
                     │ 2. Dedupe X-GitHub-Delivery on global:main
                     │ 3. Resolve installationId / owner/repo -> org:<key>
                     ▼
              Org Shard DO (org:<key>)
                ├── SQLite tables: repositories, llmEndpoints, reviews,
                │                  reviewParts, findings, learnedRules, usageLedger (+ rollups)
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

### Which shards a client may reach
A Durable Object is made by its first contact, so anyone who invents `org:<name>` could make one. `admitShard`
(`apps/api/src/auth/admitShard.ts`) is asked in the Worker before the shard is reached. Over HTTP a client gets the organization
of its token's `org` claim and `global:main`; anything else is a 403 `shard_refused`. A socket says who it is only once it
is open, so there the organization has to exist in Better Auth (a yes is kept for a day, and new lookups are limited by
address); a refused one gets a `shard_refused` frame and closes. Ember's `tokenInUpgrade` would send the token with the
upgrade instead, but in a header that Workers Logs does not redact. All this adds to `fromAuth("org")` and replaces no
check. Webhooks, jobs and `ctx.onShard` are not asked.

### Why `global:main` is strictly a thin directory
Unauthenticated GitHub webhooks carry no user JWT (and Ember's global directory feature is tracked in
`freecorps/ember#248`). Keeping `installations`, `repoDirectory`, and `webhookDeliveries` on `global:main` gives O(1)
indexed lookup from `installationId` or `owner/repo` to `org:<key>`, while keeping 100% of tenant data and review
compute isolated inside each organization's shard.

### Linking an installation to an organization
An installation starts on its GitHub login's key. `installations:linkToActiveOrg` (GitHub's setup redirect) and
`installations:syncFromGitHub` (Sync GitHub organizations) route it to the caller's active organization, after GitHub
confirms with the caller's own access token what they may do with it (`src/github/installationAccess.ts`):

| The installation is | The caller must |
| --- | --- |
| already linked to this organization | have it in `GET /user/installations` |
| not linked yet | also own the GitHub account it is installed on, or administer every repository it covers |
| linked to another organization | also own that GitHub account, and use Sync GitHub organizations (a setup link never moves it) |

- No token, a GitHub error or an answer that does not confirm access refuses the link. The token is never logged or
  stored by these functions.
- An account with only email and password can use a linked organization, but someone signed in with GitHub has to link
  the installation.
- **Self-hosted:** `GITHUB_OAUTH_CLIENT_ID` must be the client ID of the GitHub App itself (GitHub refuses
  `/user/installations` to a separate OAuth App). Grant the App the organization permission **Members: read** so GitHub
  tells who owns an organization. Without it, a repository admin can still make the first link, but nobody can move an
  organization's link. An owner can reinstall the App instead, which starts an unlinked installation.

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
  │      ├── part 1..N: generation passes in parallel (see "Generation passes"):
  │      │     concern passes (one checklist each) × samples, + intent pass, + fix-regression pass
  │      │     each pass (hedged; thinking unless the model profile turns it off for open-ended turns):
  │      │       shared prefix (diff + context pack) + its checklist + lookup tools + submit_review
  │      │       up to `generation.lookup_rounds` rounds of parallel lookups, then submit_review only
  │      │     drafts merged (one defect at one place kept once)
  │      │     If every pass failed -> 1 degraded non-thinking call (reasoning_effort: "none")
  │      ├── whole-PR system pass (when parts >= 2)  ─┐ on failure: 1 fast non-thinking pass,
  │      └── security pass                            ─┘ left out only when that fails too
  │
  ├──► evidence gates (deterministic, no LLM; ember/gates.ts)
  │      thread sync → quote re-anchor → unchanged code → hedging → rejected memory → absence claims
  │
  ├──► [after parts complete: dedupe drafts, then one verifier task per draft, parallel up to the lane's slots,
  │      sharing one deadline]
  │      ├── verify draft 1..M (fresh context each: claim + quote, numbered diff hunk, ±40 head lines,
  │      │     enclosing symbol, context-pack excerpt; closed question: real, reachable, introduced by this PR,
  │      │     actionable?)
  │      │     round 1..verify.rounds: lookup tools (read_file head/base, search_files, find_usages) or submit_verdict
  │      │     final round: submit_verdict only → verdict + rubric + deciding_lines (+ corrected_severity)
  │      │     failed / timed out / unparseable → 1 non-thinking retry with the lookups gathered so far
  │      ├── recheck earlier finding 1..K (same loop; "does the new code fix the reported failure?")
  │      └── core decideVerification (pure, thresholds as data):
  │            confirmed + reachable + actionable + introduced ─► post inline        (grade proven)
  │            confirmed + reachable + actionable, pre-existing ─► summary list     (grade proven, not counted)
  │            refuted, or confirmed but unreachable / not actionable ─► drop      (grade dismissed)
  │            undetermined or no answer ─► never inline; high/critical ─► "Needs a human look"
  │                                                                     (grade likely | unverified)
  │            severity: downgrade only; critical needs a confirmed security / data-loss finding
  │
  └──► publish (dedupe, group repeated findings, compute verdict, post GitHub review + check-run, write trace to R2)
```

### Budget & Degradation Contract
- The review profile's `budget.time_seconds` (org defaults, the Repositories view, or `.prunae.yaml` when the org
  allows it; see `docs/CONFIG.md`) sets the budget. The default is 300 seconds per stage.
- Each part, side pass and critique stage starts its clock on admission to the review lane. All model work shares
  a cutoff of the repository budget plus ten minutes from enqueue. Preparation, queue delays and preceding stages
  count against that grace period. Turns, retries and verifier calls never restart the stage clock.
- Parts and side passes get 90% of the stage budget. Each part reserves 30 seconds for fallback, leaving up to
  four minutes of analysis by default. A thinking turn or side pass gets at most five minutes. Fallback calls
  get at most two minutes each. A verifier turn gets at most 90 seconds with thinking and 45 without, and each
  verifier task keeps up to 15 seconds (at most half of what is left) for its non-thinking retry. A non-thinking stream idle for 25 seconds is aborted; a
  thinking stream gets 90 seconds, because some gateways forward no reasoning deltas.
- A verifier call that waits for an endpoint slot (`admissionMs`) does not spend its own time limit: a busy endpoint
  delays it, up to the end of the stage, and the 90 or 45 seconds start when it is admitted. The trace records the
  wait as `queuedMs`, and a critique whose calls waited a minute or more in total says so in the diagnostics.
- The critique's budget grows with its drafts: 75 seconds for each wave of drafts that fits the review lane, between
  the stage budget and twice that, never past the shared cutoff. Drafts left unverified would cost more, because
  the next push then reviews the whole pull request again.
- Side passes keep the same fallback reserve as a thinking turn, so a failed side pass can still run its fast
  non-thinking pass before the parts deadline.
- A thinking call that has not emitted a first stream event within `hedgeAfterSeconds` fires a hedged duplicate; first
  stream wins and the sibling is aborted via `AbortController`.
- A part is **never** retried from scratch on deadline expiry; it falls back once to a fast non-thinking call so files
  are not silently dropped. Only if that fallback also fails are its files listed as skipped and the verdict becomes
  `partial`.

### Generation passes
Generation is tuned for **recall**; precision is the job of the verification stage after it. A part does not ask one
generic "find the bugs" question. It runs several narrow, non-thinking passes in parallel on the part's clock, each
with one checklist drawn from the defect families of our labelled review data (`PASS_CHECKLISTS` in
`src/review/prompts.ts`):

| Pass | Looks for |
| --- | --- |
| `logic` | wrong results on ordinary inputs: inverted or incomplete conditions, wrong variable, early exits that skip owed work, two paths that disagree |
| `state` | ordering, retries and idempotency, races, stale state, half-finished operations without cleanup, state machines |
| `contracts` | changed signatures, shapes and keys vs unchanged callers, error propagation, units and formats, wiring |
| `edges` | empty / null / zero, off-by-one, limits and overflow, parsing, encoding, time zones, truncation |
| `ui` | effect dependencies, stale closures, async results after unmount, optimistic updates, loading / empty states, focus and keyboard |
| `claims` | docs, comments, messages and numbers the code contradicts; tests that cannot fail or leak global state |
| `intent` | does the code do what the PR title and description promise? (the only pass that sees them) |
| `fix_regression` | incremental rounds: did the new commits fix the earlier findings on every path, or break something else? |

- **Selection is deterministic** (`selectConcernPasses` in `src/review/focus.ts`): `logic` always runs (`claims` first
  for a docs-only part); the others are ranked by signals in the part's paths and changed lines (UI file types for
  `ui`, docs / tests / changed comments for `claims`, keyword hits for `state`, `contracts` and `edges`). The profile
  knob `generation.concern_passes` caps `auto` per level or pins a list (docs/CONFIG.md).
- **Bounded per pull request.** `auto` also has a pull-request-wide pass budget (3 / 6 / 12 by level): each part runs
  `budget / parts` concern calls, at least `logic` and at most the per-part cap; reordered samples spend the same
  budget. A small change gets the per-part cap (2 at `balanced`); a large one gets one `logic` pass per part, so
  cost and draft volume do not grow as parts × passes. Under `auto`, the `intent` and `fix_regression` passes run only
  when the pull request fits within half the pass budget (`≤ ceil(budget / 2)` parts — up to 3 parts at `balanced`),
  and only when there is a description or earlier findings.
- **Tuned on the offline eval.** Draft recall grows roughly linearly with draft volume, and every extra draft costs
  one verifier task. The `balanced` defaults (2 passes per part, 6 per pull request, one lookup round) were chosen as
  the best recall at about 10 drafts per pull request; a second lookup round cost more and did not find more.
- **Hypotheses, not proof.** Each draft names a trigger, the wrong observable result and the quoted line. There is
  no confidence floor at generation; style, naming, docs requests and "verify X" items stay banned. At most five
  drafts per pass.
- **No PR description in bug passes.** An author's "this is correct" framing lowers how many defects a model finds,
  so concern passes see only the repository, the part, its context pack and diff. The `intent` pass alone gets the
  title and description and reports where the code falls short of them.
- **Prompt reuse.** Generation passes share the system prompt and, within a sample, the part header, context
  pack and diff. Pass-specific claims, prior findings and checklists follow that prefix. Direct Anthropic requests
  mark the system and shared material with ephemeral cache breakpoints. Proxies and other providers keep their
  existing request shapes. The ledger estimates cache write premiums separately from raw input and cache hits.
  Within a part and endpoint, matching passes let one call begin first (`coordinatePrefixes`). On Anthropic, peers
  start when it receives its first event. DeepSeek writes its automatic cache as a call ends, so there peers wait for
  the first call to finish, when they share at least 16,000 characters. Either wait ends early if that call fails and
  after 20% of the peer's deadline (at most three and six seconds), and it counts against that deadline. Reuse
  remains provider-dependent, so measure spend and cache hits together.
- **Refused lookups stay in the conversation.** The last turn of a pass keeps the lookup tools, because a shorter tool
  list rewrites the head of the prompt and misses the cache. A model that asks for another lookup there gets it back
  as refused (`/turn<n>/submit`). Only if it asks again is the turn sent with `submit_review` alone
  (`/turn<n>/submit-only`), which pays for the whole prompt once more.
- **Interrupted calls count.** A call cut off after its stream started never delivers its usage report but is still
  billed. The ledger records an estimate from the text sent and received (4 characters per token, no cache hits).
- **Context budget.** The pipeline targets 50% to 100% of the configured pack limit for supplementary references and
  tests, based on estimated diff tokens, file count and hunk count. Split, oversized and sensitive parts retain the
  full target. Instructions and enclosing scopes can use the full limit. Pack diagnostics report the target,
  hard limit and actual usage. Diff coverage and output limits are independent of this target.
- **Lookups.** A pass may request lookups in up to `generation.lookup_rounds` rounds; the last turn offers
  `submit_review` only (forced when non-thinking).
- **Samples.** `generation.samples` > 1 re-runs each concern pass with the part's files and hunks reordered
  (deterministically); their drafts are unioned.
- **Merging and failures.** Drafts of all passes are merged and a repeat of one defect at one place (`isDuplicateFinding`)
  is kept once. A failed or cut-off pass marks the part `degraded` (its concern went unread) but keeps the other
  passes' drafts; only when every pass failed does the part make its single degraded call.

### Structured Output Contract
Every stage that expects a tool call (parts, side passes, the verifier, checks, chat verification) reads the
completion through `src/llm/structured.ts`. Providers that ignore `tool_choice`, stream calls as text, or spend
the output cap on reasoning can't turn a failed answer into "nothing to report":
- **Accepted answers**, most trusted first: a proper tool call; DSML or DeepSeek-native tool markup in the text;
  a JSON object in the text (fenced or bare, with prose around it); and markup inside the reasoning when the answer
  is empty. Markup quoted in a code block or code span is text, never a call. Almost-JSON arguments are fixed deterministically (`src/llm/jsonRepair.ts`). That covers unescaped
  quotes or raw newlines in strings, trailing commas, an outer code fence and prose after the object. A tail cut off by the cap loses its incomplete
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
  configured reasoning: the per-finding verifier, chat verification and checks.
- **Verifier answers.** Up to 25 distinct drafts per review (ranked by severity then confidence; lower-priority
  overflow is skipped cleanly without marking the review `partial`) each get their own verifier task
  (`src/review/critique.ts`), with shared PR and file context placed before the claim for prefix caching.
  `submit_verdict` is parsed strictly: `confirmed` needs all three rubric booleans and at least one `deciding_lines`
  entry, or it is read as `undetermined`. A turn that answers prose gets one repair call; a call that fails, times
  out, ends at `length` or stays unparseable is retried once without thinking inside the same conversation and tool
  list so the provider's prefix cache stays warm (falling back to a forced `submit_verdict`-only call only if the
  retry still asks for a lookup). A lookup asked for after the last round is refused once within the conversation, so
  the thinking verifier still decides. A draft that still has no answer is never posted inline: high or critical
  drafts with confidence of at least 0.7 are listed under "Needs a human look", and a review with drafts left without
  any answer never approves. Each answer (verdict, rubric, deciding lines, calls, lookups) is stored on the finding
  row (`findings.verifier`) and in `critique.json` in R2.
- **Rechecks.** An earlier finding whose line changed is rechecked by the same investigator with the question
  "does the new code fix the reported failure?" (`submit_fix_verdict`). It is resolved only when the answer is
  `fixed`, gives a reason and names a deciding line that is an added line of this diff.
- **Diagnostics.** Fallback reasons are counted per stage (`3 degraded (2 length, 1 no tool call)`). The counts go
  to the review body's diagnostics and to `trace.json` (`diagnostics.fallbacks`).
- **Summary coherence.** Part summaries describe what the change does and where its risk lies. Sentences that
  assert a defect are dropped before the walkthrough is published (`src/review/summary.ts`). Every defect Prunae
  stands behind is a posted finding.
- **Posting boundary.** Every GitHub adapter is wrapped by `guardOutbound` (`src/github/outbound.ts`). Review
  bodies, inline comments, replies, issue comments and check-run output lose raw tool markup before posting.
  Markup quoted in code is kept.

### Evidence Gates
Between drafting and the verifier, every draft passes deterministic gates (`@freecorps/prunae-core`
`runEvidenceGates`, wired in `ember/gates.ts`). A gate only removes a draft on positive evidence; missing inputs keep it.
Each draft gets one outcome, stored on its finding row (`gateOutcome`, `gateDetail`) and in
`traces/<org>/<reviewId>/gates.json`; dropped drafts become `dismissed` and never reach the verifier.
- **Quote** (`gates.quote`). `submit_review` requires a verbatim `quote` of the head-side code. Matching tolerates
  indentation, whitespace runs, CRLF, copied diff markers and line-number gutters, a line cut short with `…`, and a
  `…` line standing for skipped lines. Found: `line`/`endLine` move to the occurrence nearest the model's line
  (`reanchored`). Found nowhere: `quote_not_found`. No quote (older drafts), or one too short to identify code (part of a
  line under eight characters): kept, `unanchored`. The verifier is told the
  location is unverified, and an unanchored draft is posted only when it is confirmed with a deciding line on an
  added line of the diff; otherwise it is held back like an undetermined draft (`why: unanchored`).
- **Change.** A quoted range with no added line or deletion point within three lines is `unchanged_code`, except for
  security findings.
- **Hedging** (`gates.hedging`). A phrase table (`HEDGING_PHRASES`, English and Portuguese) marks requests,
  speculation, questions, test/doc asks and style preferences. Imperatives ("Verify that…") and questions count only
  at the start of the title or of a clause. The draft is dropped only when no clause without a hedge states a concrete
  failure (`CONCRETE_FAILURE_PATTERNS`). Security findings are exempt.
- **Rejected memory** (`gates.rejected_memory`). Dismissals, `-1` reactions, and `@prunae ignore` and disputing replies from people with write access
  store a fingerprint (`rejectedFindings`): normalized path, enclosing symbol (`symbols.ts`), category and stemmed
  title tokens. Same PR: Jaccard ≥ 0.5 with a compatible symbol. Other PRs: ≥ 0.8 with the same symbol, never for
  security or data-loss.
- **Regression memory is separate.** `regressionMemories` holds bugs a person confirmed as corrected after merge
  (`ember/regressions.ts`): the block a correction added or removed, its symbol, the failure condition and the
  commits. It never silences a draft, and no gate or review prompt reads it. After a review completes,
  `ember/regressionConsult.ts` compares the active ones with the full PR diff: a deterministic match (remembered lines
  removed, or faulty ones added back, and not merely moved within the file) picks at most three per part, and the finding verifier
  settles each. Results live in `regressionChecks`, only for the dashboard.
- **The package index is opt-in and holds no code.** `ember/codeIndex.ts` reads the default branch of the repositories a
  member picked as one source archive (`src/crossrepo/`), and `packages/core` `modules.ts` turns it into the names each
  package offers and each file uses. The `codeIndexes` row has state and counts; the index is
  `code-index/<org>/<id>/<run>.json` in R2. A numbered run settles the row only while it is the latest. A trigger on
  `repositories` deletes the index when a repository is disabled, however that happens.
- **Alerts between repositories use no model.** After a review completes, `ember/packageAlerts.ts` indexes the merge base and
  the head, and `packageBreaks` / `usesOfBreaks` (`packages/core`) cross what went away with the stored indexes of the other
  repositories. The `packageAlerts` row has counts only. `packageAlerts:locations` reads names and lines from R2 after
  checking each repository with the reader's GitHub token. Only for the dashboard.
- **Repeated functions are found by words.** After a review completes, `ember/repeats.ts` compares the functions the pull
  request adds with the source archive of its head (`packages/core` `repeats.ts`: weighted overlap of identifier words, no
  index). At most five pairs go to one background model call. The `repeatChecks` row has positions and answers, no code, and a
  hash of both functions carries an answer to later rounds. Only for the dashboard.
- **Local reviews are separate too.** `ember/localReviews.ts` runs a diff sent to `/local-reviews/…` through the same
  prompts, gates and verifier (`src/review/local.ts`), in one item of the review lane. `LocalHead` rebuilds the changed
  files in memory over the base commit; only base files enter the snapshot cache. The `localReviews` row is metadata, and
  the diff and result live in R2 under `local/<org>/<id>/` for at most 24 hours.
- **Absence claims.** "`x` does not exist / is not exported / is not imported", a missing module or file: checked
  against the head tree and files (declarations, export lists, `export *` re-exports, CommonJS, imports, package.json
  dependencies and workspace names) through the R2 snapshot cache, with a bounded scan. Found: `absence_refuted`,
  with `path:line` as evidence.
- **Thread state.** Resolving a Prunae review thread on GitHub (`pull_request_review_thread`, or seen when the gate
  step lists the PR's threads) marks its findings `resolved` (`resolvedVia: "github_thread"`), so later rounds stop
  carrying them and the check stops counting them. When nothing is left open, the latest review's check run turns
  `success` (`neutral` for a partial review); unresolving reopens the finding and fails the check again. A summary-only
  note below `high` from an earlier round does not count as open, as in a verdict; one of the latest round does.
- **Repeats.** A draft that repeats a finding still open from an earlier round is not posted again. When the draft is
  rated higher, the open finding takes that severity, for this round's verdict and the later ones; its comment on
  GitHub keeps the old label. A lower rating changes nothing.
- **Deleted files.** When a round's diff, or the PR's own, deletes a file, the findings open on it become `resolved` and
  their threads are resolved on GitHub. A renamed file is not a deleted one: its findings stay open.

**Approval.** A clean review approves the PR only when the revision is unchanged, every required check passed (or was
skipped or neutral, as on GitHub) and no other reviewer requests changes; Prunae's own earlier request does not count, since the approval replaces it. GitHub keeps
that request in force after a comment. When a later complete round leaves only `low` or `info` findings open, Prunae
posts its comment and dismisses its own requests for changes, which approves nothing. With a `medium` finding or an
incomplete round the PR stays blocked until Prunae approves it or someone dismisses that review. When only
running checks are missing, the review is posted as a comment and `gates:approveWhenReady` looks again for up to an
hour. It stops when a check fails, a newer review starts or a finding is open again. GitHub counts a draft as not ready:
its clean review keeps `approvalWithheld`, and `ready_for_review` looks again instead of reviewing the same head twice.
`approvedOnGitHub` keeps what GitHub got: without an approval, the dashboard says "No issues found", not "Approved".

The review diagnostics carry one line of counts per reason. The gate step never fails a review: on an error or after
30 seconds, the remaining drafts go to the verifier untouched and a notice says why.

### Incremental Scope
GitHub's [commit comparison](https://docs.github.com/en/rest/commits/commits#compare-two-commits)
lists at most 300 files. At exactly 300 the pipeline cannot tell whether it has the whole delta, so it
switches to the full PR and records `compare_limit`. If GitHub refuses that diff, the pipeline reads
[PR file pages](https://docs.github.com/en/rest/pulls/pulls#list-pull-requests-files), checks that head,
base and file count still match, then rebuilds the diff from complete patches. A reconstructed diff is
bounded at 4 MiB and 80,000 lines. The trace records `diffSource: "files"`. Omitted or truncated
reviewable patches count as missing. A manifest shorter than the declared count (including GitHub's
3,000-file ceiling) makes coverage unknown and prevents a clean verdict. Zero line counts alone cannot
prove that an omitted patch is empty. For renames the pipeline compares the head blob ID to the blob at
the previous path in the PR merge-base tree. A header alone requires identical blobs, an unchanged file
or an addition with the empty Git blob ID. A missing or truncated tree leaves unverified renames pending.
Known binary extensions remain filtered. An unrecognized binary
or a possible mode-only change without a patch stays pending when reconstructing the diff.

A follow-up round reviews only the commits since the last reviewed head when that head is an ancestor of the new
one. "Last reviewed" is the PR's latest completed round whose verdict was not `partial`: a round cut short, by a spent
quota for example, is skipped over, and the comparison from the older head covers what it missed.

When the base branch moved in between, merging it puts its commits in that comparison. Hunks and files that the PR's
own diff does not change are cut out (`src/review/incremental.ts`). If the new base does not continue the reviewed
one, as after a retarget, the full PR diff is reviewed (`base_changed`).

A follow-up round also stores the full PR diff at its head, for what must hold for the PR as a whole:

- **Merge gate.** `prunae/checks` always covers the whole PR, also when the push had no file to review, so an advisory or
  a failed check from an earlier push stays until it is fixed. Without the full diff the gate fails and nothing is approved.
- **Inline comments.** GitHub rejects a whole review over one comment outside the PR's own diff, such as one on a line the
  last commits put back as it is in the base. Only lines in both diffs get inline comments. The other findings go to the
  summary.

A push with only excluded files publishes a review when earlier findings are still open. Otherwise its check is neutral
("No eligible files"), and the next round builds on the one before it.

Webhooks can arrive out of order. `prepare` cancels the older in-flight reviews only once GitHub confirms that the push
is the PR's head. If the PR has another head, already reviewed or under review, it reads the PR again after 2 and 5
seconds, then discards the late push. When GitHub does not answer, the push counts as current.

`@prunae review-rest` and the retry after a spent quota read only the files the partial round could not. What that round
listed under "Needs a human look" is carried over, so the resumed round stays partial.

A round also reviews the full PR diff when the round it builds on was incomplete and records why
(`incrementalFallback: "prior_incomplete"` plus a detail). A round is incomplete when its verdict was `partial`,
parts failed, a significant share of parts degraded (any degraded part on a <4-part PR, or >25% degraded on a larger
one), drafts were left without a verifier answer, drafts were withheld, or its trace is missing.

---

## 3. LLM Workpool & Concurrency Governance

The org Workpool schedules stages. Each outgoing stream also needs an endpoint-specific slot.

- **Shared pool capacity.** Enqueue and settlement update the chat and review/background counts in
  `llmPoolDemand` in the same transaction as the work item. When several endpoints have work, the pool
  sums their demand up to each endpoint's lane limits and the Workpool ceiling of 1,000. Settlement
  removes the row when the endpoint has no work left.
- **Transport admission.** A shard mutation reserves an expiring `llmLeases` row for each request, including
  parallel passes within one stage. The actual endpoint determines the limit even after a mid-stage fallback.
  A hedge runs only when a second slot is available. Waiting consumes the request deadline, except for verifier calls
  (`admissionMs`). A canceled review gets no more slots, so a stage that is still running stops at its next call. The action releases
  its slots on completion, and the next admission reclaims expired rows after an interrupted action.
- **Waiting line.** Calls that find no slot wait in one line per endpoint and lane in their isolate
  (`src/llm/slotLine.ts`). Only the head asks the shard, with a backoff of up to a second, and at once when a slot is
  given back in the same isolate. The line holds plain state, not promises: the calls belong to several Worker
  invocations, and a ticket left by one that was killed is passed over after five seconds. Asking may fail for up to a
  minute (a shard restarting in a deploy) before the call fails.
- **Stages whose invocation dies.** A Worker invocation can be killed (CPU limit, eviction) without reporting. The queue
  gives its job back only after 15 minutes. So each running stage reports every 20 seconds on its `stageRuns` row, and
  `reviewPipeline:watchStage` looks at it from the shard: after 90 seconds of silence it puts the stage on the lane
  again, once, and a second silence fails the stage at once. A report from a replaced attempt is ignored. The killed
  item keeps its pool slot until its lease ends and then finishes as canceled, without running.
- **CPU per invocation.** One queue invocation runs up to ten stages, which share its CPU limit: `limits.cpuMs` in
  `ember.json` raises it from the default 30 seconds to 120.
- **Concurrency cap:** derived from the endpoint's plan (e.g., OpenDesign Go=10, Plus=20, Pro=30, Max=50) or explicit
  override. RouterPlus caps are 5 (Pass), 10 (Pass Plus) and 20 (Pass Max). Overrides can lower those caps.
- **Priority lanes:**
  - Priority `10`: `@prunae` chat & inline thread replies (uses reserved `headroomSlots`, default 2).
  - Priority `5`: Staged review parts & the per-finding verifier.
  - Priority `1`: Background indexing, walkthroughs, rule extraction, backtests.
- **Refusal handling:** `400 tier_limit_exceeded` or `429` releases the slot immediately, applies adaptive backoff, and
  retries without counting as a schema/format failure.
- **Adaptive concurrency.** Each endpoint records the last reduction to its review and background capacity.
  A concurrency refusal cuts the effective limit to 75% rounded down, with at least one slot. Under load,
  a hedged call whose first event took at least 15 seconds removes one slot. Signals within 10 seconds of a
  reduction coalesce. On admission and settlement, one slot returns per 30 elapsed seconds up to the configured
  ceiling. Chat retains its priority and full ceiling. The organization shares one Workpool across endpoints.
  `llm:poolStatus` reports the effective lanes for the requested endpoint.
- **Spent plan quota and fallback endpoints:** a provider answer that the plan's quota or credits are used up (`402`,
  `insufficient_quota`, "usage limit", "out of credits"…; the patterns live in `QUOTA_PATTERN` in
  `apps/api/src/llm/errors.ts`) is a `quota_exhausted` error. It is never waited out like a concurrency refusal. The
  endpoint is marked `exhaustedUntil` the provider's reset (30 minutes when none is given), and when the endpoint names
  a **fallback endpoint** (Costs → Endpoints → edit) the same request goes there at once with the fallback's own
  key. RouterPlus always uses its Pass model, including for inherited repository settings and fallback requests.
  OpenDesign uses the unprefixed 1214 model ID on the return route. Other endpoints keep the requested model ID.
  While the mark holds, new reviews and chat calls start on the first usable endpoint of the
  fallback chain; when it expires they return to the original. The Endpoints table shows the mark, and "Use it now"
  clears it early. Without a usable fallback the quota error fails the call as before. Disabled endpoints in the chain
  are skipped. If an automatic review publishes a partial result with known outstanding files after quota
  exhaustion, and verification finished, the scheduler makes one recovery attempt at the earliest future
  reset recorded for an enabled endpoint in the configured chain. Without a future reset it skips scheduling.
  The retry runs five seconds after reset and at least one minute after scheduling.
  The callback checks endpoint availability, the open PR,
  head and base, automation settings and the latest round. A resumed round cannot start another retry.
  Manual rounds and unknown coverage require a new review. No extra endpoint is provisioned automatically.
- **Reasoning policy:** Mechanical stages (walkthrough, file summary, rule extraction, classification) send
  `reasoning_effort: "none"` (or the provider's non-thinking flag) so tokens are spent on actual bug judgement.

---

## 4. Context Pack Without Native `tree-sitter`

Because `workerd` does not run native C extensions or subprocesses, Prunae builds high-signal context purely in JS/TS:
1. **GitHub API + R2 snapshot cache:** Fetches touched head/base files and repo tree once per `(repo, headSha)` and
   caches files in R2 so lookups across parts and verifier tasks never repeat GitHub calls.
2. **Enclosing scope & symbol extraction:**
   - Pure-TS, zero-dependency lexer + structural brace/indentation extractors in `packages/core/src/symbols.ts`
     supporting TypeScript/JavaScript/TSX, Python, Go, Rust, and Java (keeps the Cloudflare Worker bundle tiny while
     preserving exact line numbers and extracting 1 MB files in ~100 ms).
3. **Related tests & instructions:** Automatically locates sibling/mirror test files not touched by the PR and loads
   hierarchical instruction files (`AGENTS.md`, `.prunae.yaml`, per-directory `REVIEW.md`).
4. **Semantic memory:** Learned rules carry Ember's `.vectorIndex()` (`learnedRules.semantic`: Cloudflare Vectorize,
   embedded by Workers AI, one namespace per org). When more rules apply to a review part than fit in its Context
   Pack (8), `src/context/semanticRules.ts` searches it with the part's paths and changed lines, and
   `src/context/rulesRetrieval.ts` blends the similarity with path scope, BM25 and the rule's keep rate to choose
   them. The database decides which rules apply; the index only ranks them. It returns 100 rules at most: when it returns
   that many, a rule missing from them counts as close as the last one. When the search fails
   or takes over 4 seconds, the ranking falls back to BM25 and the review records a warning. Private local reviews never
   use it, because their diff goes only to the configured model endpoint. `ember dev` and the tests embed offline by
   shared words, not meaning, unless a remote AI binding is used.

---

## 5. Usage Ledger & Dashboard Reads

Every completed LLM call, and every call cut off mid-stream (`recordCutCall` in `ember/llm.ts`), inserts one
`usageLedger` row through `recordUsage` (`ember/usage.ts`), the only place that does. The ledger grows by thousands of rows a day and Ember allows 16,384 documents per query, so a dashboard
subscription never scans it. `ember/rollups.ts` holds the read models:

| Read model | Holds | Moves when |
|---|---|---|
| `usageLedger.by_hour` (Ember aggregate) | calls, tokens and cost per UTC hour and endpoint | a call is recorded, at its `createdAt` (callers may backdate) |
| `reviews.cost_by_day` (Ember aggregate) | reviews and cost per UTC day of `startedAt` and repository | a review starts, or its cost changes |
| `reviewUsage` | usage of a review in flight | a call of that review is recorded |
| `currentHourSpend` | one copy of the current hour's spend | a review ends |

- **Exactness.** `usage:summaryByEndpoint` sums whole hours from the rollup and reads ledger rows only for the hours a
  window cuts, so both windows are exact to the millisecond. One query reads at most 8,000 such rows; an hour with more
  calls than that counts whole. `overview:repositoryCosts` does the same with whole days and the reviews of cut days.
  `overview:pulse` has hour granularity: an hour's spend counts on the day its start falls in.
- **Deleted endpoints.** The pulse and the digest total the organization's whole ledger, so past spend stays after its
  endpoint is deleted. The digest's OpenDesign line needs the endpoint's provider and covers existing endpoints only.
- **Digest.** `digests:generate` covers up to 31 days. It reads up to 3,000 calls; with more, its totals come from the
  hourly rollup and `topStages` covers the latest `topStagesCalls` calls. Reviews, findings and runs have bounds too,
  and reaching one sets `truncated`, which the rendered digest states.
- **Weekly digest.** A cron on `global:main` runs `digestEmail:runWeekly` in every organization's shard.
  `orgSettings.digestSentUntil` is written in the same transaction as the webhook and the email jobs, so a second run
  sends nothing. The email component keeps its state on `global:main`. Digests pass through it as `sensitive` emails,
  whose recipient and content are deleted when the send ends, so no tenant data stays there.
- **Re-runs.** Ember re-runs a query when a row or group it read changes, and has no throttle for that. A recorded call
  therefore touches only its ledger row, its hour and `reviewUsage`. `reviews:get` adds `reviewUsage` to the row, so
  the open review shows its running cost. A trigger (`ember/triggers.ts`) folds it onto the `reviews` row in the
  transaction that ends the review. Until then review lists and repository costs leave that run's cost out, and the
  pulse shows the hour in progress as of the last review that ended.
- **Counters.** Version 2 of `pulseCounts` counts publication separately from helpful votes, dismissals and
  verified fixes. Each finding has at most one current vote. Dismissing a finding also dismisses the other published
  locations of the same issue in its review (`findings.dismissedWith`), and the vote counts once. Resolving a thread
  supplies no vote. The wire field `precision` means helpful votes divided by all explicit votes, or null when
  unrated. The UI calls it Helpful votes. Coverage counts distinct repository/PR pairs with a completed round
  covering at least one file among PRs with a non-canceled round in the same rolling week. This includes partial
  coverage.
  Before a tenant finishes its one-time migration, the query recomputes unversioned rows from up to 4,000
  findings. Reaching the review scan bound or exhausting the finding budget sets `feedbackPartial`.
  The dashboard then hides the affected ratios. Legacy dismissed rows without publication evidence stay
  outside these counts. The migration never fabricates a channel or a vote.
- **Backfill.** The aggregates group by `usageLedger.hour` and `reviews.startedDay`. Rows from before those fields sit
  in the aggregates' `undefined` group. After a deploy Ember builds the aggregates in the background; the first
  recorded call or new review starts `rollups:backfill`, which stamps the old rows newest first in small scheduled
  steps. Stamping moves a row from one group to another in one transaction, so no step or concurrent call can count
  it twice. `rollupBackfill` has a row only while this runs, and a job that lost its step resumes after 10 minutes.
- **Until it is done** the same queries scan raw rows newest first within a fixed bound. When that cuts older calls off,
  the answer carries `partial` (`spendPartial` in the pulse) and the dashboard says it is still totalling. An
  organization with no new calls keeps this path, which is exact while its ledger is small.
- **Reverting.** Ember refuses a schema that drops a field rows still have, so a revert of these read models must keep
  the optional `usageLedger.hour` and `reviews.startedDay` fields declared.
