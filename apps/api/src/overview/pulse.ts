/**
 * The organization's pulse for the dashboard Overview: daily buckets over a rolling span plus the current and
 * previous 7-day windows. Pure (no Ember context) so the bucketing and precision rules are unit-testable.
 *
 * Buckets are rolling 24-hour slices ending at `now` (bucket `days - 1` is the last 24 hours), so a sparkline never
 * depends on the viewer's or the Worker's timezone.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
export const WINDOW_DAYS = 7;

export type PulseCounts = Pick<PulseTotals, "posted" | "accepted" | "rejected" | "fixed"> & { version: 2 };

export function countFindings(findings: readonly PulseFinding[]): PulseCounts {
  const counts: PulseCounts = { version: 2, posted: 0, accepted: 0, rejected: 0, fixed: 0 };
  for (const finding of findings) {
    const outcome = findingOutcome(finding);
    if (outcome === "draft") continue;
    counts.posted++;
    if (verifiedFix(finding)) counts.fixed++;
    if (outcome !== "open") counts[outcome]++;
  }
  return counts;
}

export interface PulseReview {
  pulseCounts?: Omit<PulseCounts, "version" | "fixed"> & { version?: number; fixed?: number };
  filesReviewed?: number;
  repoId?: string;
  prNumber?: number;
  startedAt: number;
  completedAt?: number;
  status: "queued" | "preparing" | "reviewing" | "critiquing" | "publishing" | "completed" | "failed" | "canceled";
}

export interface PulseFinding {
  createdAt: number;
  status: "draft" | "posted" | "resolved" | "dismissed";
  publication?: "inline" | "summary" | "unknown";
  githubCommentId?: number;
  retracted?: boolean;
  feedback?: "helpful" | "dismiss";
  verification?: "fixed" | "still_open" | "unverifiable";
}

export interface PulseSpend {
  createdAt: number;
  estimatedUsd: number;
  estimatedPlanCredits: number;
}

export interface PulseTotals {
  /** Reviews started. */
  reviews: number;
  /** Reviews that completed (the population of `medianDurationMs`). */
  completed: number;
  medianDurationMs: number | null;
  /** Findings that reached the pull request. */
  posted: number;
  /** Posted findings a developer marked helpful. */
  accepted: number;
  /** Posted findings a developer explicitly dismissed. */
  rejected: number;
  fixed: number;
  spendUsd: number;
  spendCredits: number;
}

export interface PulseDay extends PulseTotals {
  /** Inclusive start of the 24-hour slice. */
  start: number;
}

export interface PulseWindow extends PulseTotals {
  start: number;
  end: number;
  /**
   * `accepted / (accepted + rejected)`: the share of findings developers acted on, among those they reacted to.
   * `null` until at least one posted finding has an outcome (unrated findings are not counted as wrong).
   */
  precision: number | null;
  pullRequests: number;
  coveredPullRequests: number;
}

export interface OrgPulse {
  now: number;
  days: PulseDay[];
  current: PulseWindow;
  previous: PulseWindow;
}

export type FindingOutcome = "draft" | "open" | "accepted" | "rejected";

/** Legacy summary rows without evidence of publication stay unknown once dismissed. */
export function wasPublished(f: PulseFinding): boolean {
  return f.publication !== undefined || f.githubCommentId !== undefined || f.status === "posted" || f.status === "resolved";
}

function verifiedFix(f: PulseFinding): boolean {
  // Older retractions stored both dismissal and "fixed" (the developer was right).
  return f.verification === "fixed" && !f.retracted && !(f.feedback === "dismiss" && f.status === "dismissed");
}

export function findingOutcome(finding: PulseFinding): FindingOutcome {
  if (!wasPublished(finding)) return "draft";
  if (finding.feedback === "helpful") return "accepted";
  if (finding.feedback === "dismiss") return "rejected";
  return "open";
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

interface Accumulator {
  reviews: number;
  durations: number[];
  posted: number;
  accepted: number;
  rejected: number;
  fixed: number;
  spendUsd: number;
  spendCredits: number;
}

const emptyAccumulator = (): Accumulator => ({
  reviews: 0,
  durations: [],
  posted: 0,
  accepted: 0,
  rejected: 0,
  fixed: 0,
  spendUsd: 0,
  spendCredits: 0,
});

function totalsOf(acc: Accumulator): PulseTotals {
  return {
    reviews: acc.reviews,
    completed: acc.durations.length,
    medianDurationMs: median(acc.durations),
    posted: acc.posted,
    accepted: acc.accepted,
    rejected: acc.rejected,
    fixed: acc.fixed,
    spendUsd: acc.spendUsd,
    spendCredits: acc.spendCredits,
  };
}

function merge(into: Accumulator, from: Accumulator): void {
  into.reviews += from.reviews;
  into.durations.push(...from.durations);
  into.posted += from.posted;
  into.accepted += from.accepted;
  into.rejected += from.rejected;
  into.fixed += from.fixed;
  into.spendUsd += from.spendUsd;
  into.spendCredits += from.spendCredits;
}

const finite = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);

export function buildPulse(input: {
  now: number;
  days: number;
  reviews: readonly PulseReview[];
  findings: readonly PulseFinding[];
  spend: readonly PulseSpend[];
}): OrgPulse {
  const days = Math.max(WINDOW_DAYS * 2, Math.floor(input.days));
  const start = input.now - days * DAY_MS;
  const buckets = Array.from({ length: days }, emptyAccumulator);
  const bucketOf = (at: number): Accumulator | undefined => {
    if (!(at >= start && at <= input.now)) return undefined;
    return buckets[Math.min(days - 1, Math.floor((at - start) / DAY_MS))];
  };

  for (const review of input.reviews) {
    const bucket = bucketOf(review.startedAt);
    if (!bucket) continue;
    bucket.reviews += 1;
    if (review.pulseCounts?.version === 2) {
      bucket.fixed += review.pulseCounts.fixed ?? 0;
      bucket.posted += review.pulseCounts.posted;
      bucket.accepted += review.pulseCounts.accepted;
      bucket.rejected += review.pulseCounts.rejected;
    }
    if (review.status === "completed" && review.completedAt !== undefined && review.completedAt >= review.startedAt) {
      bucket.durations.push(review.completedAt - review.startedAt);
    }
  }
  for (const finding of input.findings) {
    const bucket = bucketOf(finding.createdAt);
    if (!bucket) continue;
    const outcome = findingOutcome(finding);
    if (outcome === "draft") continue;
    bucket.posted += 1;
    if (verifiedFix(finding)) bucket.fixed++;
    if (outcome === "accepted") bucket.accepted += 1;
    if (outcome === "rejected") bucket.rejected += 1;
  }
  for (const row of input.spend) {
    const bucket = bucketOf(row.createdAt);
    if (!bucket) continue;
    bucket.spendUsd += finite(row.estimatedUsd);
    bucket.spendCredits += finite(row.estimatedPlanCredits);
  }

  const windowOf = (from: number, to: number): PulseWindow => {
    const acc = emptyAccumulator();
    for (let i = from; i < to; i++) merge(acc, buckets[i] as Accumulator);
    const totals = totalsOf(acc);
    const rated = totals.accepted + totals.rejected;
    // A quota retry that succeeds covers the PR once. Canceled rounds never add a PR.
    const prs = new Set<string>();
    const covered = new Set<string>();
    for (const review of input.reviews) {
      if (review.repoId === undefined || review.prNumber === undefined || review.status === "canceled") continue;
      const day = Math.min(days - 1, Math.floor((review.startedAt - start) / DAY_MS));
      if (day < from || day >= to || review.startedAt > input.now) continue;
      const id = review.repoId + "/" + review.prNumber;
      prs.add(id);
      if (review.status === "completed" && (review.filesReviewed ?? 0) > 0) covered.add(id);
    }
    return {
      start: start + from * DAY_MS,
      end: start + to * DAY_MS,
      ...totals,
      pullRequests: prs.size,
      coveredPullRequests: covered.size,
      precision: rated > 0 ? totals.accepted / rated : null,
    };
  };

  return {
    now: input.now,
    days: buckets.map((acc, i) => ({ start: start + i * DAY_MS, ...totalsOf(acc) })),
    current: windowOf(days - WINDOW_DAYS, days),
    previous: windowOf(days - 2 * WINDOW_DAYS, days - WINDOW_DAYS),
  };
}
