# Offline freecorps eval

See the [dashboard precision study (Portuguese)](precision/README.md) for a separate audit of published
reviews, the Overview counters and the difference between developer feedback and measured precision.

A repeatable, offline measure of the staged review pipeline on **real freecorps pull requests**, scored against what
the maintainer actually did with peer review bots' findings. Run it before and after every reviewer change (prompts,
critique policy, models, budgets) and compare the two runs.

It lives in `apps/api/eval/` and runs under Bun/Node. It is never imported by the Worker (`apps/api/tsconfig.json`
does not include it, and nothing under `ember/` or `src/` imports it), and `packages/core` stays untouched. Because it
is offline tooling, it may use Node APIs the Worker cannot: `node:fs`, `node:zlib`, and `child_process` for `gh api`
(dataset build only) and `git rev-parse` (to record the commit a run measured; `GITHUB_SHA` wins when set).

```text
apps/api/eval/
  cli.ts                      bun run eval <build|stats|run|score|compare|list>
  labels/<repo>.json          curated labels: reviewed commit + paraphrased mustFind / mustNotPost issues
  fixtures/<repo>-<pr>.json.gz  frozen fixtures built from the labels (committed)
  planted/                    defects planted on purpose, same format, never in the default dataset (committed)
  results/<runId>/            one run: run.json, labels.json, outputs/, score.json, report.md   (gitignored)
  .cache/                     LLM responses, judge verdicts and GitHub responses by request hash (gitignored)
```

## Dataset

76 fixtures over 76 PRs: brigade 12, ember 12, freecorpsNFE 22, mail 9, prunae 21 (every prunae PR #29–#50).
278 **mustFind** labels and 186 **mustNotPost** labels.

| repo | fixtures | mustFind | mustNotPost |
| --- | --- | --- | --- |
| brigade | 12 | 42 | 9 |
| ember | 12 | 57 | 41 |
| freecorpsNFE | 22 | 39 | 69 |
| mail | 9 | 43 | 1 |
| prunae | 21 | 97 | 66 |

**Shadow PRs.** freecorpsNFE #949, #950, #952, #953, #954, #960, #969, #972 and prunae #43–#50 were reviewed by Prunae
in production next to the peer bots. Keep them out of tuning (prompt or policy changes judged on them) when you want an
unbiased holdout: `--only` with these ids runs the group alone. On freecorpsNFE #952 and #954 the labels also cite
Prunae's own fixed findings (posted in the review body, so the source is the review id). freecorpsNFE #968 is neither
labelled nor in the dataset: its reviewable diff (1.8 MiB) is above the 512 KiB ceiling.

- **mustFind**: an issue a peer bot (mira = `freecorps-review[bot]`, gitar, cursor, coderabbit, or Prunae itself on
  the prunae repo) raised and the maintainer **fixed**. Categories: logic, ui-state, error-handling, concurrency,
  test-gap, docs, security, config (dependencies, app configuration, module wiring).
- **mustNotPost**: an issue a bot raised and the maintainer **rejected**, with the reason category (`intended`,
  `misread`, `missing-context`, `already-handled`, `speculative`, `low-value`). Posting it is a measured false positive.
- Findings nobody decided (IGNORED) are not labels and are not scored.
- Each label stores path, line range, a short neutral one-line **paraphrase written for this dataset**, the category,
  and the source comment ids. Bot comment text is never stored.
- When several bots flagged the same defect, the label keeps one paraphrase and lists every source comment.

Each fixture is one PR at **one reviewed commit**: the commit carrying the most labelled findings (earliest on ties).
Labels posted on other commits of the same PR are left out, because the code they point at may not exist at the
fixture's commit. The fixture's `bundle` is a Quality Lab `BacktestFixtureBundle` (diff + head file subset +
`groundTruth` = mustFind), so `stagedArmRunner` replays it unchanged and the Quality Lab can load it too.

### Rebuilding

```sh
bun run eval build                 # all label files → apps/api/eval/fixtures
bun run eval build --only mail#61  # one PR (repo#pr or a whole repo name)
bun run eval stats
```

The builder uses the authenticated `gh` CLI (read-only) and caches every response in `eval/.cache/github`, so a
rebuild is offline and byte-identical (gzip with a zero mtime). For each labelled PR it:

1. Resolves the diff base. A `baseSha` in the label file wins. Otherwise, when the reviewed commit is still in the PR
   history, the merge base of the PR base and that commit. When the commit was force-pushed away (rebased stacks such
   as `mail`), it walks the reviewed commit's history while commit subjects match the PR's final commits and takes the
   parent of the oldest match, which keeps a rebased parent branch out of the diff.
2. Fetches `base...reviewedSha` and drops the sections the pipeline skips anyway (lockfiles, generated, vendored,
   binary). PRs whose reviewable diff exceeds 160 KiB are skipped unless the label file sets `maxDiffKiB`
   (ember#420, freecorpsNFE#950, prunae#41 and prunae#43–#47 and #49 do).
3. Archives head files: labelled changed files first, then the other changed files, one hop of their relative imports,
   and sibling tests (max 40 files, 64 KiB each, 480 KiB total), through `sanitizeFixture` (redaction, sensitive files
   dropped).

Fixtures store text after redaction and diff filtering, so rebuild them when either changes, then run a new baseline:
runs over different snapshots are not comparable. The last rebuild (2026-12-31) restored code the older redaction had cut.
`build` does not touch `eval/planted/`.

To add a PR, append it to `labels/<repo>.json` (`validateLabelFile` explains any mistake) and run `build`.

### Planted defects

`eval/planted/` holds defects someone put into the code on purpose, after a review of them came back clean. They have no
pull request and no bot comment (`source.planted`), so they stay out of the dataset and of every number above. Run them
alone, with repeats, when a model or a prompt changes:

```sh
bun run eval run --fixtures apps/api/eval/planted --repeat 5 --label planted
```

| id | defect | production, 2026-12-28 |
| --- | --- | --- |
| `planted#1` | `exitCodeOf` (`packages/cli/src/cli.ts`) compares severities with `>=` instead of `<=`. `SEVERITIES` starts at `critical`, so a critical finding exits 0 | found in 1 of 5 local reviews; the 4 misses never reached the verifier |

Naming the order and the rule in a comment next to the line did not help (0 of 6), while a plainly inverted `typeof` check was
found every time (3 of 3): the reviewing turns, which run without thinking on DeepSeek, miss the index arithmetic.

## Running

Configure the endpoint with environment variables only. The key is sent only in the request header; it is never
written to results, caches or logs.

| variable | default | meaning |
| --- | --- | --- |
| `PRUNAE_EVAL_API_KEY` | — | endpoint key (not needed with `--stub` or `--cache-only`) |
| `PRUNAE_EVAL_PROVIDER` | `opendesign`, or `openai-compatible` when a base URL is set | preset (`opendesign`, `openai`, `anthropic`, `openai-compatible`, …) |
| `PRUNAE_EVAL_BASE_URL` | preset URL | e.g. `https://amr-link.open-design.ai/v1` |
| `PRUNAE_EVAL_MODEL` | `deepseek-v4.1-flash` | model for every pipeline stage |
| `PRUNAE_EVAL_REVIEW_REASONING` | `none` | review turns and side passes (`none`/`low`/`medium`/`high`) |
| `PRUNAE_EVAL_VERIFY_REASONING` | `high` | the per-finding verifier |
| `PRUNAE_EVAL_JUDGE_MODEL` | the model | same-defect judge (always non-thinking) |
| `PRUNAE_EVAL_PLAN` / `PRUNAE_EVAL_MAX_IN_FLIGHT` | — / 8 | caps concurrent requests |

Review defaults to non-thinking because DeepSeek V4.1 Flash in thinking mode tends to reason until the output cap on
open-ended review calls and never call `submit_review`; verification keeps thinking.

```sh
export PRUNAE_EVAL_API_KEY=...              # never commit it
export PRUNAE_EVAL_MODEL=deepseek-v4.1-flash-eco

bun run eval run --limit 5                  # a cheap smoke run (at least 1)
bun run eval run --label baseline           # all 76 fixtures
bun run eval run --repeat 3 --label var     # variance: each repeat has its own cache namespace
bun run eval run --only prunae,ember#418    # repo names or repo#pr
bun run eval run --review-reasoning none --verify-reasoning high --model deepseek-v4.1-flash
bun run eval run --stub                     # offline oracle: proves the plumbing, scores mean nothing
```

Generation can be tuned apart from verification:

```sh
bun run eval run --drafts-only --label gen       # stop after the reviewing stage: draft metrics only, no critique spend
bun run eval run --passes logic,state --lookup-rounds 1 --samples 2 --max-passes 3 --intent-pass off
```

`--passes` (`auto` or a list), `--max-passes` (the `auto` cap per part), `--pass-budget` (the `auto` passes per PR), `--lookup-rounds`, `--samples`, `--intent-pass` and
`--fix-regression-pass` override the balanced profile's generation knobs for the run (recorded in `run.json`).
`--part-tokens N` overrides the diff budget of one part, so smaller attention windows can be compared.
Fixtures carry no PR description and no earlier rounds, so the intent and fix-regression passes never run here.

Other flags: `--concurrency N` fixtures at once (default 4), `--tolerance N`, `--judge llm|proximity`,
`--cache-only` (fail on any cache miss, no key needed), `--no-cache`, `--real-clock`, `--max-calls N` and
`--max-usd X` per fixture (defaults 60 and $2).

**Caching and reproducibility.** Every LLM call is cached on disk under a hash of the endpoint identity, the repeat
salt and the request fields that shape the answer (not transport timeouts). Re-running the same code over the same
fixtures replays from the cache for free, and the replay reports the original tokens, cost and latency. Any prompt or
pipeline change produces new requests and therefore live calls.

**Clock.** By default the review runtime's clock is frozen during a run, so stage budgets never expire and a cached
replay takes the same path as the live run. Each call still has its transport deadline. This approximates
production, where parts run in parallel on their own stage clocks. `--real-clock` restores wall-clock budgets
(the staged runner then shares one budget across a fixture's parts sequentially).

**Evidence gates.** The replay runs the evidence gates between the drafts and the verifier, as production does, with the
default settings and no rejected-finding memory. They read the archived head subset, so a draft on a file outside it is
kept `unanchored` instead of being checked. Each output's notes hold the `evidence gates: …` line and one
`gate=<reason> {path, line, category, title}` entry per dropped draft. To find gate false negatives, look for dropped
drafts that sit near a mustFind label.

**Verifier.** Each output's notes also hold one JSON line per verified draft: its location (and `unanchored` when
the gates could not place it), the verdict with its rubric and reason, the lookup rounds used and the disposition
(`post`, `pre_existing`, `human_look`, `drop`). A draft no verifier call answered is withheld, as in production, and
counted in a `verifier: N draft(s) without a verdict` note instead of failing the fixture.

## Scoring

A posted finding and a label are a **candidate pair** when they are on the same path and within ±8 lines (ranges;
`--tolerance`). Candidates are visited nearest first (mustFind before mustNotPost on ties). Each is confirmed by a
cheap non-thinking judge call ("do these two describe the same underlying defect? yes/no"), and a confirmed pair uses
up both sides. Judge verdicts are cached like every other call. `--judge proximity` skips the judge. A judge call that
fails after retries leaves its pair unmatched; the report counts those failures and flags them next to the judge
cost, and `--cache-only` scoring stops on a missing verdict instead of scoring it as a miss. A replay that failed is
left out of the mustNotPost rate (it posted nothing, which says nothing about precision) but its mustFind labels
still count as misses.

`report.md` and `score.json` give, per repeat:

- **draft recall**: the same matching (path, ±8 lines, judge) over every pre-critique draft of parts and side passes,
  so generation is measured apart from verification. Also drafts per PR, mustNotPost labels some draft raised (the
  verifier must drop them), draft recall per repository and category, and drafts and matched labels per generation
  pass. Each replay records its drafts in `outputs/` (`drafts`), even when a later stage failed;
- **gated draft recall**: the same metrics over the drafts that survived the evidence gates (`gatedDrafts` in
  `outputs/`), so the gates' recall cost can be read as the gap between the two rows;
- mustFind **recall**: overall (failed fixtures count as misses), on labels inside the diff, on completed fixtures
  only, per repository and per category;
- **mustNotPost posted**: rejected issues Prunae posted anyway, per repository and per rejection reason;
- **extras**: posted findings that match no label. This is a precision proxy, not a false-positive count: no bot may
  have raised them, or nobody decided them;
- comments per PR, cost (tokens, USD and plan credits with the usage ledger's math), model time per PR (p50/p90/max),
  part paths (`one_turn`, `two_turn`, `degraded`, `failed`), calls by stage, errored calls, calls that hit the output
  cap, tool calls with invalid JSON arguments, failed fixtures by stage;
- with `--repeat`, mean/stdev/min/max of the headline metrics, and per-label hit counts.

Re-score a run without replaying (for instance with another tolerance), and compare two runs:

```sh
bun run eval score <runId> --tolerance 12
bun run eval compare <runA> <runB>      # headline deltas, per-repo recall, labels that flipped
bun run eval list
```

### Paired estimates

New runs record a fingerprint of each complete fixture including the reviewed commit, context and labels.
`compare` pairs all repeats only when the snapshots, repeat counts, judge fingerprint, scoring tolerance
and completed output inventory match. A recorded execution failure contributes missed positives to operational
recall. Missing output, older metadata and draft-only runs leave the paired estimate unavailable. The original
first-repeat table and label flips remain available for diagnosis.

The paired report pools counts and resamples whole PRs with replacement on both sides together, keeping the
repeats of each PR together. It uses 2,000 deterministic draws and the 2.5th and 97.5th percentiles of B minus A.
It withholds intervals below ten PRs or when more than 2.5% of draws lack a denominator. Precision here is
limited to matched labels, with `mustFind` hits divided by all hits on either class. An unmatched comment
requires independent adjudication. An empty denominator produces `n/a`. Inspect failures and unclear judge
answers before interpreting the interval. Model time sums call latency and differs from end-to-end wall time.

The staged replay deduplicates gated drafts before verification and uses the production cap of 25 distinct
drafts. Run the same frozen set with `--max-verified-drafts 50` to audit the cap offline. The output notes list
capped locations, duplicate IDs and individual verdicts. Higher caps can increase cost, and the existing
per-fixture call and spend limits still apply. Compare identical settings otherwise. For a local smoke test
use `bun run eval run --stub --repeat 3` with and without the override, then compare the two run IDs. The stub
knows the labels and cannot validate reviewer quality.

## Caveats

- **Recall is relative.** Labels come from what other bots raised and the maintainer then fixed. Recall measures how
  much of the union of peer-bot findings that mattered Prunae also finds. A real defect no bot raised is invisible
  here, and lands in "extras".
- **Extras are not false positives.** Treat a rise in extras as a prompt to read them, not as a regression by itself.
- mustNotPost labels are what the maintainer rejected for a peer bot. Prunae posting the same claim is very likely
  noise, but the labels are not exhaustive.
- mail has almost no mustNotPost labels (the maintainer rarely replied there), and freecorpsNFE is rejection-heavy.
  Read per-repository numbers next to the overall ones.
- Labels were assigned to the commit the bots reviewed. Where the maintainer fixed an issue silently (prunae #29–#38),
  the FIXED label comes from reading the follow-up diff.
- The fixture holds a subset of head files. Lookups outside that subset answer "missing", which can make the pipeline
  less certain than in production.
- Model outputs vary between runs even at temperature 0; use `--repeat` before trusting small deltas.
