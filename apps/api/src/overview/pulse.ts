/**
 * The organization's pulse for the dashboard Overview: daily buckets over a rolling span plus the current and
 * previous 7-day windows. Pure (no Ember context) so the bucketing and precision rules are unit-testable.
 *
 * Buckets are rolling 24-hour slices ending at `now` (bucket `days - 1` is the last 24 hours), so a sparkline never
 * depends on the viewer's or the Worker's timezone.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
export const WINDOW_DAYS = 7;

export type PulseCounts = Pick<PulseTotals, "posted" | "accepted" | "rejected">;

export function countFindings(findings: readonly PulseFinding[]): PulseCounts {
  const counts = { posted: 0, accepted: 0, rejected: 0 };
  for (const finding of findings) {
    const outcome = findingOutcome(finding);
    if (outcome === "draft") continue;
    counts.posted++;
    if (outcome !== "open") counts[outcome]++;
  }
  return counts;
}

export interface PulseReview {
  pulseCounts?: PulseCounts;
  startedAt: number;
  completedAt?: number;
  status: "queued" | "preparing" | "reviewing" | "critiquing" | "publishing" | "completed" | "failed" | "canceled";
}

export interface PulseFinding {
  createdAt: number;
  status: "draft" | "posted" | "resolved" | "dismissed";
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
  /** Findings that reached the pull request (anything but drafts). */
  posted: number;
  /** Posted findings a developer marked helpful, resolved, or a fix verification confirmed. */
  accepted: number;
  /** Posted findings a developer dismissed (and that were not later accepted). */
  rejected: number;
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
}

export interface OrgPulse {
  now: number;
  days: PulseDay[];
  current: PulseWindow;
  previous: PulseWindow;
}

export type FindingOutcome = "draft" | "open" | "accepted" | "rejected";

export function findingOutcome(finding: PulseFinding): FindingOutcome {
  if (finding.status === "draft") return "draft";
  if (finding.feedback === "helpful" || finding.status === "resolved" || finding.verification === "fixed") return "accepted";
  if (finding.feedback === "dismiss" || finding.status === "dismissed") return "rejected";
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
  spendUsd: number;
  spendCredits: number;
}

const emptyAccumulator = (): Accumulator => ({
  reviews: 0,
  durations: [],
  posted: 0,
  accepted: 0,
  rejected: 0,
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
    if (review.pulseCounts) {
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
    return {
      start: start + from * DAY_MS,
      end: start + to * DAY_MS,
      ...totals,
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
