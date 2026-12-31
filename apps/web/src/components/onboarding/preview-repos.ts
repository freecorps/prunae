export interface OnboardingRepo {
  id: string;
  fullName: string;
  language: string;
  /** Absent when it is not known: Prunae only sees the pull requests it reviewed. */
  openPulls?: number;
  /** The saved auto-review setting. */
  autoReview?: boolean;
}

/** Repositories shown in the preview workspace before a GitHub App installation exists. */
export const PREVIEW_REPOS: readonly OnboardingRepo[] = [
  { id: "r1", fullName: "freecorps/prunae", language: "TypeScript", openPulls: 7 },
  { id: "r2", fullName: "freecorps/ember", language: "TypeScript", openPulls: 12 },
  { id: "r3", fullName: "freecorps/opendesign-sdk", language: "Go", openPulls: 3 },
  { id: "r4", fullName: "freecorps/infra", language: "HCL", openPulls: 1 },
];
