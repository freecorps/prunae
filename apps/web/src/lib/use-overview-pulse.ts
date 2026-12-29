import { makeFunctionReference } from "@freecorps/ember-client";
import { createContext, useContext } from "react";

/**
 * Web-side mirror of `apps/api/src/overview/pulse.ts`: the org's daily activity over rolling 24-hour slices ending
 * at the server clock, plus the last 7 days and the 7 before them.
 */
export interface PulseTotals {
  reviews: number;
  completed: number;
  medianDurationMs: number | null;
  /** Findings that reached the pull request. */
  posted: number;
  /** Posted findings marked helpful. */
  accepted: number;
  /** Posted findings dismissed. */
  rejected: number;
  fixed: number;
  spendUsd: number;
  spendCredits: number;
}

export interface PulseDay extends PulseTotals {
  start: number;
}

export interface PulseWindow extends PulseTotals {
  start: number;
  end: number;
  /** `accepted / (accepted + rejected)`; `null` until a posted finding has an outcome. */
  precision: number | null;
  pullRequests: number;
  coveredPullRequests: number;
}

export interface OrgPulse {
  now: number;
  days: PulseDay[];
  current: PulseWindow;
  previous: PulseWindow;
  /** The server is still totalling older calls, so spend can read low. */
  spendPartial?: true;
  feedbackPartial?: true;
}

export const PULSE_REF = makeFunctionReference<"query", Record<string, never>, OrgPulse>("overview:pulse");

export type OverviewPulseState =
  | { status: "loading"; pulse: null }
  | { status: "ready"; pulse: OrgPulse }
  | { status: "error"; pulse: null; error: string };

export const OverviewPulseContext = createContext<OverviewPulseState | null>(null);

/** The Overview's KPIs, from `<OverviewPulseProvider>`. */
export function useOverviewPulse(): OverviewPulseState {
  const ctx = useContext(OverviewPulseContext);
  if (!ctx) throw new Error("useOverviewPulse must be used inside <OverviewPulseProvider>");
  return ctx;
}
