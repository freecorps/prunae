# Review configuration

How a Prunae review behaves (models, time budget, comment volume, verification bars, side passes, scope) is a
**review profile**: one typed object resolved per review from layered settings, with the source of every value.

The settings descriptor `REVIEW_SETTINGS` in `packages/core/src/profile.ts` is the single source of truth. It drives
validation, the `.prunae.yaml` reader, level presets, the merge and its provenance, the dashboard editors, the review
diagnostics line and the "Copy as .prunae.yaml" export. Every key below comes from it.

## Layers and precedence

```text
level preset  <  org defaults  <  repository (dashboard)  <  .prunae.yaml `review:` (PR base)
  "default"         "org"              "repo"                          "file"
```

1. **Level preset.** `quiet`, `balanced` (default) or `thorough` sets the defaults of the behaviour knobs.
2. **Org defaults.** Settings → Review defaults. Models and reasoning are stored in the org's model roles (the same
   rows Costs & Models edits, which keep each role's endpoint). Every other key is stored on the org shard
   (`orgSettings.reviewDefaults`).
3. **Repository.** Repositories → a repository's profile. Stored on the repository row (`repositories.reviewProfile`).
   Rows from before review profiles read their `reviewModel`, `mechanicalModel`, `reviewInstructions` and
   `timeBudgetSeconds` (other than the untouched default of 300) as this layer, so no migration is needed. Saving a
   profile rewrites those columns from the layer.
4. **`.prunae.yaml`.** The `review:` section of `.prunae.yaml` (or `.prunae.yml`) at the repository root, read from
   the **PR base** revision, like every other policy file. A PR that changes it takes effect after it merges.

`level` is itself a setting and can be set in any layer. The highest layer that sets it picks the preset; then the
explicit values of each layer override the preset in precedence order. A repository that sets `level: quiet` still
keeps an org's explicit `comments.max_inline: 20`.

Most keys **replace** the lower layer's value. `paths.ignore`, `paths.include` and `instructions` **add up**: globs are unioned across
layers and instruction texts are joined in layer order. A lower layer's globs cannot be removed from a higher one.

The resolved profile is archived with every review (the `prepare` trace in R2, `profile` field) with its per-key
sources and warnings. The review body's collapsed diagnostics start with a summary line, for example:

```text
profile: balanced (repo) · max 15 inline · floor medium · nits summary
```

`(repo)` is where the level came from. Switched-off passes, `incremental off`, an explicit concern-pass list, extra
samples and the number of extra ignored globs are appended when they apply. Warnings follow as `review profile: …` lines.

## Invalid values never fail a review

A value that does not validate, an unknown key, a `review:` section that is not a mapping, or an unreadable or
malformed `.prunae.yaml` is reported as a warning in the review diagnostics, and the value falls back to the lower
layer. The review always runs. Invalid values or keys inside `review:` never affect `checks`, `merge_gate` or
`visual`. A YAML syntax error is different: it makes the whole file unreadable, so the checks run reports the broken
configuration (as it did before review profiles existed) and the review ignores the file's settings with a warning.

Each check under `checks:` is judged on the changed files its `paths` match (all of them without `paths`). One prompt holds
up to 60,000 characters of diff. When the checks' files together exceed that, each set of files gets its own call. A check
whose own files do not fit is reported as not evaluated, unless what was read already breaks it. That makes the gate
`warn` and withholds the approval, so give checks narrow `paths`, especially where large lockfiles or generated files change.

Dashboard edits are stricter: the API rejects the whole edit if any value is invalid.

## Cost guard: `repoFileOverrides`

An org setting (Settings → Review defaults → ".prunae.yaml may change") limits which keys a repository's
`.prunae.yaml` may change:

| Value | `.prunae.yaml` may set |
|---|---|
| `behavior` (default) | every key except models, reasoning, the time budget and generation samples |
| `all` | every key |

Under `behavior`, the cost keys (`models.*`, `budget.time_seconds` and `generation.samples`) in `.prunae.yaml` are
ignored, each with a warning. Level presets never change a cost key, so `level: thorough` in `.prunae.yaml` cannot raise spend either.

Endpoints, API keys and any other credential are never settings: the LLM endpoint of each model role is chosen in
Costs & Models (or on the repository) only.

## Keys

| Key | Type | Default | What it does |
|---|---|---|---|
| `level` | `quiet` \| `balanced` \| `thorough` | `balanced` | Picks the preset for the behaviour knobs. |
| `models.review.model` | model id | provider default | Model of review parts and side passes. Cost key. |
| `models.review.reasoning` | `auto` \| `none` \| `low` \| `medium` \| `high` | `auto` | Thinking effort of review turns. `auto` uses the model's recommendation for the role; `none` disables thinking. Cost key. |
| `models.verify.model` | model id | the review model | Model of the verifier that investigates every draft, one at a time (the `critique` role). Cost key. |
| `models.verify.reasoning` | `auto` \| `none` \| `low` \| `medium` \| `high` | `auto` | Thinking effort of verifier turns. `auto` uses the model's recommendation for the role. A failed verifier call is retried once without thinking whatever this says. Cost key. |
| `models.mechanical.model` | model id | the review model | Model of the single non-thinking fallback call. Cost key. |
| `budget.time_seconds` | integer 1–900 | `300` | Seconds of model work per review stage (see ARCHITECTURE.md, Budget & Degradation Contract). Cost key. |
| `comments.max_inline` | integer 0–50 | `15` | Inline comments per review. The rest are listed in the summary. |
| `comments.min_severity` | `critical` \| `high` \| `medium` \| `low` \| `info` | `medium` | Findings below this severity are listed in the summary instead of posted inline. |
| `comments.nits` | `off` \| `summary` \| `inline` | `summary` | `low` and `info` findings: `off` drops them (recorded as dismissed), `summary` lists them in the summary, `inline` treats them like any other finding (still subject to `min_severity`). |
| `verify.rounds` | integer 0–4 | `2` | Lookup rounds the verifier may spend per draft (reading head or base files, searching, finding usages) before it must answer. `0` answers from the supplied excerpts alone. Each round is one model call. |
| `verify.inline` | `confirmed_only` \| `confirmed_and_likely` | `confirmed_only` | Which verifier outcomes become inline comments. `confirmed_only` posts only drafts the verifier confirmed. `confirmed_and_likely` also posts *likely* drafts (undetermined, but every rubric answer was yes), at most `medium`. |
| `verify.min_confidence` | number 0–1 | `0.5` | Reviewer confidence a likely draft needs to be posted under `confirmed_and_likely`. No effect under `confirmed_only`. |
| `gates.quote` | `required` \| `prefer` \| `off` | `required` | Quote gate. Each finding quotes the head-side code it is about and is re-anchored to where that quote occurs. `required`: a quote found nowhere in the file drops the finding (`quote_not_found`), and a quoted range outside the change (± 3 lines) drops it too (`unchanged_code`, except security findings). `prefer`: a quote that is not found keeps the finding, marked unanchored. `off`: no quote or change checks. Findings without a quote, or with one too short to identify code, are always kept, marked unanchored. |
| `gates.hedging` | boolean | `true` | Drops findings that only ask to verify, confirm, consider, document or test something, speculate ("might", "could potentially") or ask a question, when no clause states a concrete failure (`hedging`). Security findings are exempt. English and Portuguese. |
| `gates.rejected_memory` | `same_pr` \| `repo` \| `off` | `repo` | Drops drafts that repeat a finding a maintainer rejected (dismissed, `-1`, or `@prunae ignore` or a disputing reply from someone with write access): `same_pr` within the PR; `repo` also near-identical ones (same file, enclosing symbol and category, title tokens ≥ 0.8 Jaccard) from other PRs, never for `security` or `data-loss` (`previously_rejected`). |
| `passes.system` | boolean | `true` | Whole-PR cross-file pass (runs when the PR has two or more parts). |
| `passes.security` | boolean | `true` | Dedicated security pass (runs when the PR has two or more parts). |
| `generation.concern_passes` | `auto` or a list of `logic`, `state`, `contracts`, `edges`, `ui`, `claims` | `auto` | Narrow generation passes each review part runs in parallel, one checklist each (see ARCHITECTURE.md, Generation passes). `auto` always runs `logic` and adds the others by file types and changed lines, up to 1 (`quiet`), 2 (`balanced`) or 4 (`thorough`) per part, and at most 3, 6 or 12 for the whole pull request (a part of an n-part review runs `budget / n`, at least `logic`). A list runs exactly those passes. |
| `generation.lookup_rounds` | integer 1–4 | `1` | Rounds of file lookups a pass may request before it must report. |
| `generation.samples` | integer 1–3 | `1` | Runs of each concern pass; extra runs see the part's files and hunks in another order, and their drafts are combined before verification. Multiplies generation calls; under `auto` the samples share the pull-request pass budget, so large pull requests drop them first. Cost key. |
| `generation.intent_pass` | boolean | `true` | One extra pass per part that checks the code against the PR title and description. Only this pass sees the description; it runs only when the PR has one. |
| `generation.fix_regression_pass` | boolean | `true` | On an incremental round, one extra pass per part that gets the earlier rounds' findings and their replies and asks whether the new commits fixed them fully or broke something else. |
| `paths.ignore` | list of globs | `[]` | Extra exclusions on top of the built-in lockfile, generated, vendored, minified and binary rules, and bulk data (a JSON/CSV/XML-like file with more than 2,000 changed lines; list it in `paths.include` to review it anyway). Adds up across layers. Excluded files are counted in the summary and listed in the trace. |
| `paths.include` | list of globs | `[]` | Files kept in review even when a built-in rule would skip them (lockfile, generated, vendored, minified, bulk data). `paths.ignore` still wins. Adds up across layers. |
| `incremental` | boolean | `true` | On a push after a completed review, review only the commits since the last fully reviewed head, without what a merge of the base branch brought in. `false` reviews the full PR diff every time. |
| `instructions` | text, up to 4000 characters | empty | Free text added to the repository instructions (`AGENTS.md`, `REVIEW.md`) of every part and side pass. Adds up across layers. |

The evidence gates run between drafting and the verifier, without a model (see ARCHITECTURE.md, Evidence Gates).
Absence claims ("`x` does not exist / is not exported / is not imported", a missing module or file) are always
checked against the head revision and dropped when the thing exists (`absence_refuted`). The review diagnostics
show one line of counts, for example `evidence gates: 7 checked, 3 dropped (2 quote not found, 1 hedging), 1
re-anchored`. Each finding row keeps its gate outcome and detail, and `traces/<org>/<reviewId>/gates.json` keeps all
of them, so gate precision can be measured.

`models.review`, `models.verify` and `models.mechanical` also accept a model id directly (`models: { review: gpt-5.2 }`).

The mechanical model has no reasoning setting: by the pipeline's contract the fallback call never thinks.

### Reasoning per role

Reasoning is set per role, never globally, and the level presets do not touch it. The default `auto` asks the model
for its recommendation for that role (`apps/api/src/review/roleReasoning.ts`); a model without one gets no reasoning
parameter, so the provider default applies. DeepSeek models (`deepseek-*`, including `deepseek-v4.1-flash` and
`-eco`) recommend:

| Role | `auto` resolves to | Why |
| --- | --- | --- |
| review | `none` | Open-ended review turns with thinking do not converge on DeepSeek. |
| verify | `high` | Closed per-finding verification with thinking converges and grades better. |

Pin a level (in the dashboard, or in `.prunae.yaml` when `repoFileOverrides` is `all`) to override the
recommendation. The resolved models and reasoning of each review are recorded in its prepare trace (`models`).

### Defaults per level

Only behaviour keys differ between levels.

| Key | `quiet` | `balanced` | `thorough` |
|---|---|---|---|
| `comments.max_inline` | 5 | 15 | 30 |
| `comments.min_severity` | `high` | `medium` | `low` |
| `comments.nits` | `off` | `summary` | `inline` |
| `verify.inline` | `confirmed_only` | `confirmed_only` | `confirmed_and_likely` |
| `verify.min_confidence` | 0.6 | 0.5 | 0.4 |
| `generation.concern_passes` (`auto`: passes per part, per PR) | up to 1, 3 | up to 2, 6 | up to 4, 12 |
| `generation.lookup_rounds` | 1 | 1 | 2 |
| `generation.intent_pass` | `false` | `true` | `true` |
| every other key | default | default | default |

Generation knobs change how many model calls a review makes, but they never extend the time budget: every pass of a
part runs on the part's clock, and a pass that runs out of time is reported, not retried.

## Example `.prunae.yaml`

```yaml
# .prunae.yaml (repository root, read from the PR base)
review:
  level: quiet
  comments:
    max_inline: 8          # quiet would post 5
    nits: "off"            # quote it, or write `off` (YAML reads a bare off as false; both mean off)
  verify:
    rounds: 3              # one more lookup round per draft than the default
    inline: confirmed_only
  gates:
    quote: prefer          # keep findings whose quote is not found, marked unanchored
    rejected_memory: same_pr
  passes:
    security: true
  generation:
    concern_passes: [logic, state, contracts]   # or auto
    lookup_rounds: 2
    intent_pass: true
  paths:
    ignore: ["fixtures/**", "docs/generated/**"]
  incremental: true
  instructions: |
    Money is stored in integer cents. Flag any float arithmetic on amounts.
  # Only honoured when the org sets repoFileOverrides to "all":
  models:
    review: { model: deepseek-v4.1-flash-eco, reasoning: auto }   # auto: none for DeepSeek review turns
    verify: { reasoning: high }
  budget:
    time_seconds: 600

checks:                    # pre-merge checks and the merge gate are unchanged
  - name: Migration safety
    instructions: Every new SQL migration must be reversible.
    paths: ["migrations/**"]
```

The Repositories view's **Copy as .prunae.yaml** button produces this section from a repository's effective
dashboard configuration (cost keys are left out under `behavior`).

## Retired settings

A retired key is ignored. In `.prunae.yaml` it produces a warning that names its replacement; in a stored org or
repository layer it is dropped silently, so dashboards saved before the change keep loading.

| Key | Retired by | Migration |
|---|---|---|
| `verify.unverified_min_confidence` | the per-finding verifier | Drafts the verifier cannot confirm are never posted inline, whatever their confidence. High and critical ones with confidence of at least 0.7 are listed under "Needs a human look". To post more, set `verify.inline: confirmed_and_likely`. `verify.min_confidence` now gates only those likely drafts. |

## Adding a setting

1. Add one entry to `REVIEW_SETTINGS` in `packages/core/src/profile.ts`: `key` (the dotted `.prunae.yaml` path),
   `label`, `description`, `group`, `kind`, `default`, optional per-level `presets`, `cost: true` if it spends money
   or time, `combine: "append"` if layers should add up.
2. Read `profile.values["<key>"]` where it takes effect (the pipeline receives one resolved `ReviewProfile`).
3. Document it in the table above.

Validation, the YAML reader, provenance, the dashboard editors, the effective config panel and the YAML export pick
it up with no other change.

## Automatic reviews

Settings → Automatic reviews holds two switches for the whole organization. They are not review settings: neither
`.prunae.yaml` nor a repository's profile can change them.

- **Auto-review new repositories** (on): the auto-review state a repository starts with. Existing ones keep theirs.
- **Review draft pull requests** (off): when off, a draft waits until it is marked ready. `@prunae review` always works.

## Weekly digest

Every Monday at 12:00 UTC each organization that had reviews in the last seven days gets a digest of them: verdicts, top
findings, checks, autofixes and spend. It goes out two ways:

- **Webhook**: the `digest.weekly` event, to the outbound webhooks that subscribe to it.
- **Email**, only to members who turn it on under Settings → Weekly digest. Each types an address and confirms it with
  a code. Emails stop when they turn it off or leave the organization.

To send emails, a server needs a Workers Paid plan, a domain enabled for sending in Cloudflare Email Service, and
`DIGEST_FROM` in `apps/api/ember.json` with a sender on that domain. `DASHBOARD_URL` adds a link to
Settings to each email. Without `DIGEST_FROM` the webhook still goes out and Settings says that email is not set up.

## CI failure analysis (pilot)

In GitHub App settings, grant **Actions: read-only**, subscribe to **Workflow run** and approve the
permission change on the installation. Turn on **CI failure analysis** in the organization or repository
review profile (repository wins, off by default). Only dashboard settings can enable it, even when all file
overrides are allowed. Completed pull request workflows must identify exactly one PR at the latest reviewed
head in the installed repository. Push workflows, ambiguous associations and stale attempts are ignored.
A successful rerun supersedes the failure for that workflow. No CI events change review verdicts.

Review details show a single private CI section for the current head. Each failing workflow links to
its first failed job among the first 100 jobs of that attempt, or to the run if job details are missing.
The analyzer streams the log and scans its last 512 KiB, where failures are reported. It discards the log
after redaction and extraction. Only structured evidence is saved on the org shard. No LLM calls, raw
log storage, or public GitHub comments are involved.

A compiler diagnostic or Actions annotation must match an added line in the PR diff to show a location.
A package-relative path, as printed by tools run inside a monorepo package, is matched only when a single
changed file has it.
Missing coordinates, unavailable diffs or diffs over two million characters yield job-level information.
Runner outages are reported separately. A location is a lead to verify by rerunning the step, not proof of
causation. Disable the dashboard setting to stop analysis and hide existing summaries.

## PR intent verification (pilot)

Give the GitHub App read access to Issues and subscribe to Issues and Pull request events. Enable
PR intent verification in the organization or repository profile. It defaults off and cannot be
enabled from YAML. A completed review looks up GitHub closing references for its current head.
Only same-repository issues are read. More than five links or missing access makes the analysis unavailable.
Each issue contributes up to ten checklist items or lines under Acceptance criteria or Requirements
(including Portuguese headings), each at most 400 characters. Issue edits and PR description edits
refresh the latest completed review when it is still the latest round. No criteria means no decision.
Evidence already stored for that review is kept once its PR is closed or merged at the reviewed head, and
through rate limits, network errors and GitHub 5xx responses. Lost access, or deleting or transferring the
issue, still removes it.

The dashboard's Acceptance criteria table is private to the organization. After a review completes,
one background verification call evaluates up to 12 criteria against the full current PR diff, including
earlier commits on incremental rounds. It uses up to four saved Context Packs (6,000 characters each).
A diff over 80,000 characters is skipped. Review exclusions, default file filters, common credential
paths, documentation and files with detected secrets are omitted from the diff sent to the model. Excess criteria and missing evidence stay inconclusive.
Issue edit webhooks refresh at most 50 linked PRs. Decisions are scoped to the review head and issue
versions. An unchanged edit can reuse completed evidence.

The configured critique model takes precedence over the review model. Enabling this feature sends
redacted criteria, code and context to the configured endpoint and records usage under the intent stage.
The model must quote an added implementation line exactly. Test-only references cannot support a
decision. Treat the result as a suggestion for human review. It never changes the PR verdict, posts
a GitHub comment or blocks the main review.

## Regression memory (pilot)

Enable regression memory in the organization or repository profile. It defaults off and cannot be enabled
from YAML. The GitHub App needs read access to Contents, which reviews already use.

A default-branch commit or a merged pull request body that says `This reverts commit <sha>` or `Fixes: <sha>`,
with the full SHA of a merge Prunae reviewed, is listed under Quality Lab → Regressions. It is only a lead. A pull
request corrected more than once is listed once per correction, and each can become a memory.
A person picks the block of code that corrected the bug, says when the bug shows up and may name a test the
correction changed. Any member of the organization can do this. The stored code is read again from GitHub when
saving and redacted. Diffs over 80,000 characters are refused. Tests, comments, documentation, default file
filters, common credential paths and files with detected secrets are not offered. Neither are blocks where every line
has fewer than eight characters besides spaces: they could not be recognized later.

Archiving, restoring and deleting are audited. Only an archived memory can be deleted, and its correction can
then be recorded again. Turning the setting off stops recording; existing memories stay visible and manageable.
Memories are private to the organization. Recording calls no model.

When a review completes, the active memories of the repository are compared with the whole pull request diff. A
memory is checked only when the pull request removes lines of a remembered protection, or adds back at least half
of a remembered faulty block, in the same file or in another file under the same symbol. Lines that moved within a
file do not count, nor do copies in tests. When the same lines show up in another file, the model decides whether they
moved or only look alike. Up to three memories per review part go to the critique model, one at a time, in
the background lane; usage is recorded under the regression stage. Without a match there is no model call. Memories over
that limit, and those whose file GitHub did not give, are listed as not checked. When the protected file is deleted and
at least three lines and a fifth of its code show up in another file, the protection is looked for there.

A confirmed failure, decided by a line the pull request changed, appears in the review page as "Known regressions",
with the original pull request, the correction and the line. Unsettled checks are listed as such, and a check that
could not run (no endpoint, no access to GitHub, a diff over 1,000,000 characters, an interrupted run) is reported
instead of looking clean, and so is one still going. A pull request merged or closed meanwhile is still checked. While
the endpoint's quota is spent, its fallback answers. Answers for a superseded head are discarded. Archiving a memory hides everything derived from it. The pilot
posts nothing to GitHub and changes no finding, verdict or check run.

A faulty block that returns in different words is not recognized. Declarations such as
`export const save = mutation({...})` have no symbol for the extractor, so their memories are not followed to
another file.

## Repeated functions (pilot)

Points out functions a pull request adds that the repository already has. Enable Repeated functions in the organization or
repository profile. It defaults off and cannot be enabled from YAML.

After a review completes, Prunae takes the functions the whole pull request adds and compares them by the words in their
identifiers with every function at its head, read in one download from GitHub. Nothing is downloaded when the pull request
adds no function, and no model is called when nothing looks alike. Otherwise one background call judges the five closest pairs:
only a function the existing one could replace is reported, in the review page under "Repeated functions", with both places
and a sentence on how to reuse it. Later rounds keep the answer of a pair whose code did not change.

The critique model takes precedence over the review model. Both functions of each pair go to the configured endpoint, redacted,
and usage is recorded under the repeats stage. Names, positions and the sentence are stored, no code. The pilot posts nothing
to GitHub and changes no finding, verdict or check run.

What it does not see:

- Functions under 4 lines or over 120, methods, functions inside others, and anything in test files, generated or vendored files, ignored paths and
  languages other than JavaScript, TypeScript, Python, Go, Rust and Java.
- The same job written with other words. On Prunae's own history, comparing by meaning with embeddings found almost nothing more.
- Two alike functions added by the same pull request, and a function that calls the one it resembles.
- Files over 1 MiB. Repositories with over 150 MiB of source, and diffs over 1,000,000 characters, are not compared.

## Package index (pilot)

Cross-repository intelligence: which packages a repository publishes, with the names each entry point
exports, and which package names the files of a repository use. Pick repositories under Settings → Package index, for
the packages they publish, the packages they use, or both. A repository nobody picked is not indexed, and
`.prunae.yaml` cannot pick one. Any member of the organization can. The GitHub App needs read access to Contents and
the Push event, which reviews and regression memory already use.

Each run reads the head of the default branch in one download from GitHub. It starts when a repository is picked, when
its default branch is pushed to and with **Read again**. While a run fails, the index before it stays. Limits: files over
1 MiB are skipped and counted; repositories over 20,000 JavaScript, TypeScript and manifest files, or 1 GiB unpacked,
are refused. `node_modules`, `vendor` and `third_party` folders and minified files are ignored.

Only names, paths, line numbers and declared version ranges are stored, in R2, never code. No model is called and nothing
is posted to GitHub. Settings shows counts only. The index is deleted when the repository is no longer picked, leaves the
GitHub App or can no longer be read.

What it does not see:

- An entry point is marked partial when some of its names are unknown: it uses CommonJS or a wildcard path, re-exports
  everything from another package, or its source was not found (`dist/x.js` is looked up as `src/x` and `x`).
- `import("pkg")`, `require("pkg")` and `import "pkg"` count as a use of the package without names. Modules loaded by a
  computed name are listed apart.
- Private packages and packages without a name are not listed as published. Path aliases such as `@/x` are not packages.
- Versions are the ranges in `package.json`, not what the lockfile resolved.
- Only the first name of `export const a = 1, b = 2` is seen.

### Alerts between repositories

When a review completes in a repository picked as a publisher, and another repository is picked as a user, Prunae compares
what the packages offer at the pull request's merge base and at its head. The review page lists, under "Impact on other
repositories", each package, entry point or exported name that went away and that another picked repository imports. There
is no model call, and the pilot posts nothing to GitHub and changes no finding, verdict or check run. A pull request that
is not reviewed is not checked.

- The whole pull request is compared, also on incremental rounds. The check downloads the source archive of both commits,
  or only the head when the stored index is at the merge base. Nothing is downloaded when no JavaScript, TypeScript or
  `package.json` file changed.
- "May no longer be exported" means the name could still be there: the entry point is partial, a wildcard path covers it or
  its source was not found.
- Only removals count. A changed signature or type, or a changed behavior, is not reported. A renamed export is a removal.
- The importing repository must declare the package in a `package.json` of the same folder or one above.
  `workspace:`, `file:`, `link:` and `portal:` dependencies, and packages the repository publishes itself, are its own copies.
  `npm:` aliases are followed. The declared range is shown, not evaluated: a pinned version breaks only on upgrade.
- `import("pkg")`, `require("pkg")` and `import "pkg"` count for a removed package or entry point, not for a removed name.
- The other repositories are compared as they were last indexed. Those without an index are counted as not compared. A
  check that could not run is reported instead of looking clean.

Every member sees how many lines and repositories are affected. Their names, files and lines appear under **Show where**,
only for the repositories that GitHub confirms, with the reader's own sign-in, that they can open. Without a GitHub sign-in
none is named. They are read from the current index, so a repository that stopped using the name since shows no line, and
one that is no longer picked disappears.

## Local reviews (pilot)

A local review reads a diff before it is pushed. Enable local reviews in the organization or repository profile. It
defaults off and cannot be enabled from YAML. Each member then creates a token under Settings → Local review tokens.
The browser makes the token and shows it once; the API stores only its SHA-256 hash. A token starts local reviews and
reads its owner's, nothing else. It lasts 90 days and stops working when it is revoked, which also cancels the reviews
it started, or when its owner leaves the organization. A member can have ten.

| Request | Answer |
|---|---|
| `POST /local-reviews/<owner>/<repo>` with `{ "baseSha", "diff" }` | `202` with `id` and `expiresAt` |
| `GET /local-reviews/<owner>/<repo>/<id>` | `status`, and `result` once `completed` |
| `DELETE /local-reviews/<owner>/<repo>/<id>` | `status` after canceling |

Send `Authorization: Token prl_…` (not `Bearer`, which carries dashboard sessions). A missing, expired or revoked token,
an unknown repository and one of another organization all get the same `401`. `baseSha` is a full commit SHA and
`diff` the output of `git diff` against it. Refusals: `400` malformed, `403` turned off, `409` no model or canceled,
`410` expired, `413` over 512 KiB or 3,000 files, `422` no changes, a path outside the repository or a possible secret,
`429` over a limit (with `Retry-After`), `503` storage unavailable. A possible secret is reported by file and line,
never by value, and nothing is stored. A real-looking key counts even beside a word like "example", and so does a
credential file such as `.env` in a test folder; templates (`.env.example`) do not. Besides known key formats, it covers
passwords written out next to their name (`password: "…"`), except in test and sample files.

The base files are read from GitHub and the changed files are rebuilt in memory, so the review uses the same profile,
instructions, learned rules, evidence gates and verifier as a pull request. It creates no pull request, comment, check
run, finding or memory. The time budget is the profile's, up to five minutes. Each member can have two reviews going
and start 20 an hour, and an organization can have five going. Sending the same diff again while it is being reviewed
returns the same review. Usage is recorded under the local review stage.

`coverage` is `partial`, with the reasons in `limitations`, when the base commit is not on GitHub or differs from the
one the diff was taken from, when `.prunae.yaml` could not be read, when a part or a claim got no answer or a reduced check, or when a
suspicion needs a human look. No findings in a partial review does not mean the change is clean.

The diff and the result are private to the member who sent them and are deleted from R2 24 hours after the request.
Canceling, revoking or failing deletes them at once. The rest of the row (who, when, status, counts and cost) stays,
with no path or code. The diff is sent to the configured model endpoint, like that of a pull request.

### The `prunae review` command

Requires Node 24 and Git. Build it with `bun run build:cli`, then run `node packages/cli/dist/prunae.mjs` (one file with no
dependencies: copy it anywhere, or run `npm link` in `packages/cli` to get `prunae`). Put the token in `PRUNAE_TOKEN`;
there is no option for it, so it stays out of the shell history of each run.

```sh
prunae review --dry-run         # what would be sent; makes no request
prunae review                   # tracked changes since the last commit
prunae review --staged          # only the index
prunae review --base main       # everything since your branch left main, commits included (with --staged, minus what is not staged)
```

It prints the destination, base commit, files and volume before sending, and asks for confirmation the first time for each
server and repository. Without a terminal it needs `--yes`. Binaries, files `.gitignore` names (even when tracked) and
`--exclude` matches are left out, and untracked files are never sent. `--exclude` globs start at the repository root, and
one that matches no changed file prints a warning; on Windows, `\` works like `/`. A possible secret blocks the whole request; there is
no option to send it anyway. Lock and generated files are sent, but the repository's filters keep them from the model.
The review compares with the base commit on GitHub: when the last commit is not pushed, use `--base <pushed branch>`.

In a pre-commit hook, name a pushed base and stop the commit only on exit code `1`:

```sh
#!/bin/sh
prunae review --staged --base origin/main --yes
[ $? -ne 1 ]
```

Without `--base`, every commit after the first unpushed one gets an incomplete review. Exit code `2` also covers changes
with nothing to review (only lock files, binaries or renames) and an unreachable server, so stopping on it would block
ordinary commits. This hook therefore lets a commit through when its review is incomplete or refused, for example over a
possible secret; read what it prints.

Exit codes: `0` clean or no changes, `1` a finding at or above `--fail-on` (default `medium`), `2` an error, a canceled
review, an incomplete one, whatever it found, or output that nobody reads (a closed pipe). `--json` prints one object with `status`, `exitCode` and `result` or
`error`. Ctrl+C cancels the review on the server. The command collects no telemetry.
