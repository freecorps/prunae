import type { OrgPulse, PulseDay, PulseTotals, PulseWindow } from "@/lib/use-overview-pulse";

const DAY_MS = 86_400_000;
const SPAN = 14;

/** Hand-tuned daily activity for the preview workspace (oldest first): a quiet weekend, a busier current week. */
const SERIES: ReadonlyArray<
  readonly [reviews: number, medianSec: number, accepted: number, rejected: number, usd: number]
> = [
  [9, 212, 6, 3, 0.31],
  [12, 198, 8, 3, 0.42],
  [4, 240, 2, 1, 0.14],
  [2, 186, 1, 1, 0.07],
  [11, 205, 7, 2, 0.39],
  [14, 221, 9, 4, 0.51],
  [10, 196, 6, 3, 0.36],
  [13, 188, 9, 2, 0.47],
  [15, 176, 11, 2, 0.55],
  [6, 169, 4, 1, 0.21],
  [3, 181, 2, 0, 0.1],
  [14, 172, 10, 2, 0.5],
  [17, 165, 12, 2, 0.62],
  [12, 158, 9, 1, 0.44],
];

function sum(days: readonly PulseDay[], start: number, end: number): PulseWindow {
  const totals: PulseTotals = {
    reviews: 0,
    completed: 0,
    medianDurationMs: null,
    posted: 0,
    accepted: 0,
    rejected: 0,
    fixed: 0,
    spendUsd: 0,
    spendCredits: 0,
  };
  const durations: number[] = [];
  for (const day of days) {
    totals.reviews += day.reviews;
    totals.completed += day.completed;
    totals.posted += day.posted;
    totals.accepted += day.accepted;
    totals.rejected += day.rejected;
    totals.fixed += day.fixed;
    totals.spendUsd += day.spendUsd;
    totals.spendCredits += day.spendCredits;
    if (day.medianDurationMs !== null) durations.push(day.medianDurationMs);
  }
  durations.sort((a, b) => a - b);
  totals.medianDurationMs = durations.length ? (durations[Math.floor(durations.length / 2)] ?? null) : null;
  const rated = totals.accepted + totals.rejected;
  return {
    ...totals,
    start,
    end,
    pullRequests: totals.reviews,
    coveredPullRequests: totals.completed,
    precision: rated ? totals.accepted / rated : null,
  };
}

/** A 14-day pulse ending at `now`, shaped like `overview:pulse`'s answer. */
export function createPreviewPulse(now: number): OrgPulse {
  const origin = now - SPAN * DAY_MS;
  const days: PulseDay[] = SERIES.map(([reviews, medianSec, accepted, rejected, usd], index) => {
    const completed = Math.max(0, reviews - (index === SPAN - 1 ? 2 : 0));
    return {
      start: origin + index * DAY_MS,
      reviews,
      completed,
      medianDurationMs: completed ? medianSec * 1000 : null,
      posted: accepted + rejected + Math.round(reviews * 0.6),
      accepted,
      rejected,
      fixed: Math.floor(accepted / 2),
      spendUsd: usd,
      spendCredits: usd * 0.27,
    };
  });
  const split = origin + 7 * DAY_MS;
  return {
    now,
    days,
    previous: sum(days.slice(0, 7), origin, split),
    current: sum(days.slice(7), split, now),
  };
}
