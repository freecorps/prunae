/**
 * A repository's review budget bounds model work. Queued stages may reclaim time spent waiting,
 * up to one shared grace period measured from review creation. Turns in a stage share one clock.
 * Keep a reserve for the single fast fallback and stop stalled streams independently.
 */

export const STAGE_WAIT_GRACE_MS = 10 * 60_000;
/** A running stage reports this often that it is alive. */
export const STAGE_BEAT_MS = 20_000;
/** Without a report for this long the invocation that ran the stage is gone. */
export const STAGE_SILENT_MS = 90_000;
/** Times a stage may run: a second one replaces an invocation that died, a third would not fit the review's cutoff. */
export const STAGE_MAX_ATTEMPTS = 2;
/** A repair call converts text it is handed; it never needs long. */
export const REPAIR_CALL_CAP_MS = 60_000;

export interface BudgetSettings {
  /** Default 300. */
  timeBudgetSeconds: number;
  /** Share of the budget for parts + side passes. Default 0.9. */
  partsShare: number;
  /** Share of the budget for self-critique. Default 1. */
  critiqueShare: number;
  /** Floor for the one degraded non-thinking call. Default 30. */
  degradedCallSeconds: number;
  /** Hedge a thinking stream that has not emitted its first event after this long. Default 20. */
  hedgeAfterSeconds: number;
  /** Upper bound for building one part's Context Pack in `prepare`. Default 20. */
  contextPackSeconds: number;
  /** A thinking turn with less time than this left is not started (the part degrades at once). Default 10. */
  minThinkingSeconds: number;
  /** Cap for a single thinking turn so a stalled/looping call degrades quickly instead of burning the whole budget. Default 300. */
  maxThinkingTurnSeconds: number;
}

export const DEFAULT_BUDGET_SETTINGS: Readonly<BudgetSettings> = {
  timeBudgetSeconds: 300,
  partsShare: 0.9,
  critiqueShare: 1,
  degradedCallSeconds: 30,
  hedgeAfterSeconds: 20,
  contextPackSeconds: 20,
  minThinkingSeconds: 10,
  maxThinkingTurnSeconds: 300,
};

/** Absolute deadlines of one review (epoch ms). Plain data: it is passed between Workflow steps. */
export interface ReviewBudgetPlan {
  startedAt: number;
  timeBudgetMs: number;
  partsDeadlineAt: number;
  critiqueDeadlineAt: number;
  hardDeadlineAt: number;
  degradedCallMs: number;
  hedgeAfterMs: number;
  contextPackMs: number;
  minThinkingMs: number;
  maxThinkingTurnMs?: number;
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function share(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback;
}

export function resolveBudgetSettings(...layers: ReadonlyArray<Partial<BudgetSettings> | undefined>): BudgetSettings {
  const merged: Partial<BudgetSettings> = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [key, value] of Object.entries(layer) as [keyof BudgetSettings, number | undefined][]) {
      if (value !== undefined) merged[key] = value;
    }
  }
  const d = DEFAULT_BUDGET_SETTINGS;
  const partsShare = share(merged.partsShare, d.partsShare);
  return {
    timeBudgetSeconds: positive(merged.timeBudgetSeconds, d.timeBudgetSeconds),
    partsShare,
    critiqueShare: Math.max(partsShare, share(merged.critiqueShare, d.critiqueShare)),
    degradedCallSeconds: positive(merged.degradedCallSeconds, d.degradedCallSeconds),
    hedgeAfterSeconds: positive(merged.hedgeAfterSeconds, d.hedgeAfterSeconds),
    contextPackSeconds: positive(merged.contextPackSeconds, d.contextPackSeconds),
    minThinkingSeconds: positive(merged.minThinkingSeconds, d.minThinkingSeconds),
    maxThinkingTurnSeconds: positive(merged.maxThinkingTurnSeconds, d.maxThinkingTurnSeconds),
  };
}

export function planReviewBudget(startedAt: number, settings: BudgetSettings): ReviewBudgetPlan {
  const timeBudgetMs = Math.round(settings.timeBudgetSeconds * 1000);
  return {
    startedAt,
    timeBudgetMs,
    partsDeadlineAt: startedAt + Math.round(timeBudgetMs * settings.partsShare),
    critiqueDeadlineAt: startedAt + Math.round(timeBudgetMs * settings.critiqueShare),
    hardDeadlineAt: startedAt + timeBudgetMs,
    degradedCallMs: Math.round(settings.degradedCallSeconds * 1000),
    hedgeAfterMs: Math.round(settings.hedgeAfterSeconds * 1000),
    contextPackMs: Math.round(settings.contextPackSeconds * 1000),
    minThinkingMs: Math.round(settings.minThinkingSeconds * 1000),
    maxThinkingTurnMs: Math.round(settings.maxThinkingTurnSeconds * 1000),
  };
}

/** Reads the plan against a clock. */
export class BudgetTracker {
  readonly plan: ReviewBudgetPlan;
  readonly #now: () => number;

  constructor(plan: ReviewBudgetPlan, now: () => number = Date.now) {
    this.plan = plan;
    this.#now = now;
  }

  /**
   * Anchor one stage at admission. Never renew the grace period across stages. `critiqueNeedMs` is what the critique
   * is expected to take: a review with many drafts gets up to twice its share, still inside the review's cutoff (its
   * budget plus the grace, from creation).
   */
  static forStage(plan: ReviewBudgetPlan, now: () => number, critiqueNeedMs = 0): BudgetTracker {
    const delay = Math.min(STAGE_WAIT_GRACE_MS, Math.max(0, now() - plan.startedAt));
    const critiqueMs = plan.critiqueDeadlineAt - plan.startedAt;
    const room = STAGE_WAIT_GRACE_MS + plan.hardDeadlineAt - (plan.critiqueDeadlineAt + delay);
    const extra = Math.max(0, Math.min(critiqueNeedMs - critiqueMs, critiqueMs, room));
    return new BudgetTracker({
      ...plan,
      startedAt: plan.startedAt + delay,
      partsDeadlineAt: plan.partsDeadlineAt + delay,
      critiqueDeadlineAt: plan.critiqueDeadlineAt + delay + extra,
      hardDeadlineAt: plan.hardDeadlineAt + delay + extra,
    }, now);
  }

  now(): number {
    return this.#now();
  }

  /** Milliseconds left before the parts / side-pass deadline (may be negative). */
  partsRemainingMs(): number {
    return this.plan.partsDeadlineAt - this.#now();
  }

  critiqueRemainingMs(): number {
    return this.plan.critiqueDeadlineAt - this.#now();
  }

  /**
   * Deadline for a thinking turn of a part: what is left before the parts deadline, minus the degraded fallback's
   * reserve. `null` when that is below `minThinkingMs` (the part goes straight to its degraded call).
   */
  thinkingTurnMs(): number | null {
    const ms = this.partsRemainingMs() - this.plan.degradedCallMs;
    if (ms < this.plan.minThinkingMs) return null;
    return this.plan.maxThinkingTurnMs !== undefined ? Math.min(ms, this.plan.maxThinkingTurnMs) : ms;
  }

  /**
   * Side passes use the same per-call cap as thinking turns and, like parts, keep the fallback's reserve so a failed
   * thinking pass can still run its fast non-thinking pass. `null`: go straight to that fast pass.
   */
  sidePassMs(): number | null {
    return this.thinkingTurnMs();
  }

  /**
   * Deadline for one repair call (a cheap non-thinking conversion of an unreadable answer): at most a minute, and
   * when `keepReserve` the fallback's reserve stays untouched. `null` when less than five seconds would remain.
   */
  repairCallMs(keepReserve: boolean): number | null {
    const left = keepReserve ? this.partsRemainingMs() - this.plan.degradedCallMs : Math.min(this.critiqueRemainingMs(), Math.max(this.partsRemainingMs(), this.plan.degradedCallMs));
    const ms = Math.min(left, REPAIR_CALL_CAP_MS);
    return ms >= 5_000 ? ms : null;
  }

  /**
   * The fallback can use up to two minutes of unused part time or its configured reserve, whichever
   * is larger. The critique deadline bounds both. Skip if less than a second remains.
   */
  degradedCallMs(): number | null {
    const unused = Math.min(this.partsRemainingMs(), 120_000);
    const ms = Math.min(this.critiqueRemainingMs(), Math.max(unused, this.plan.degradedCallMs));
    return ms >= 1000 ? ms : null;
  }
}
