/**
 * Shapes of the offline freecorps eval (`docs/EVAL.md`).
 *
 * ```text
 * eval/labels/<repo>.json         hand-curated labels: reviewed commit + paraphrased mustFind / mustNotPost issues
 * eval/fixtures/<repo>-<pr>.json.gz  built by `eval build`: a Quality Lab fixture bundle + the labels, frozen
 * eval/planted/                   defects planted on purpose, same fixture format; never in the default dataset
 * eval/results/<runId>/           one run (gitignored): per-fixture outputs, score.json, report.md
 * eval/.cache/                    LLM responses and judge verdicts keyed by request hash (gitignored)
 * ```
 */
import type { BacktestFixtureBundle } from "../../src/quality/backtest.ts";

/** Defect families used to break recall down. */
export const LABEL_CATEGORIES = ["logic", "ui-state", "error-handling", "concurrency", "test-gap", "docs", "security", "config"] as const;
export type LabelCategory = (typeof LABEL_CATEGORIES)[number];

/** Why the maintainer rejected a finding. */
export const REJECTION_REASONS = ["intended", "misread", "missing-context", "already-handled", "speculative", "low-value"] as const;
export type RejectionReason = (typeof REJECTION_REASONS)[number];

export type LabelKind = "mustFind" | "mustNotPost";

/** Where a label came from: the peer bot comment whose outcome the maintainer decided. Never its text. */
export interface LabelSource {
  bot: string;
  commentId: number;
}

/** One labelled issue, as curated in `eval/labels/<repo>.json`. */
export interface LabelInput {
  kind: LabelKind;
  path: string;
  line: number;
  endLine?: number;
  /** A short neutral paraphrase of the defect, in our own words. */
  description: string;
  category: LabelCategory;
  /** Required on `mustNotPost`. */
  reason?: RejectionReason;
  sources: LabelSource[];
}

export interface LabelledPr {
  pr: number;
  /** The commit the labelled findings were posted on (40 hex chars). */
  reviewedSha: string;
  /** Pins the diff base. When omitted the builder resolves it (see `build.ts`). */
  baseSha?: string;
  /** Raises the reviewable-diff cap for one PR the eval must keep (the default skips larger PRs). */
  maxDiffKiB?: number;
  labels: LabelInput[];
}

/** `eval/labels/<repo>.json`. */
export interface LabelFile {
  /** `owner/name`. */
  repo: string;
  prs: LabelledPr[];
}

export interface EvalLabel extends LabelInput {
  /** Stable within a fixture: `f1`, `f2`, … for mustFind and `n1`, … for mustNotPost. */
  id: string;
  /** Whether the anchored line is an added or context line of the fixture diff. */
  inDiff: boolean;
}

export type BaseStrategy = "pinned" | "merge-base" | "rewritten-history";

/** `eval/fixtures/<repo>-<pr>.json.gz`. */
export interface EvalFixture {
  version: 1;
  /** `<repo>#<pr>`, e.g. `brigade#206`. */
  id: string;
  /** Short repository name, e.g. `brigade`. */
  repo: string;
  /** Replayed by `stagedArmRunner`. `groundTruth` mirrors the mustFind labels so the Quality Lab can load it too. */
  bundle: BacktestFixtureBundle;
  labels: EvalLabel[];
  source: {
    prUrl: string;
    reviewedSha: string;
    baseSha: string;
    baseStrategy: BaseStrategy;
    /** Diff sections dropped before archiving (lockfiles, generated and vendored files). */
    droppedDiffFiles: number;
    /** The defect was put there on purpose, on top of `baseSha`: no pull request or bot comment backs its labels. */
    planted?: true;
  };
}

/** What scoring needs from a fixture (`labels.json` of a run stores only this). */
export type ScoredFixture = Pick<EvalFixture, "id" | "repo" | "labels">;
