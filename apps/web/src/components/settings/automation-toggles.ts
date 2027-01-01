import type { OrgAutomation } from "@/lib/use-reviews-data";

export const AUTOMATION_TOGGLES: readonly { key: keyof OrgAutomation; label: string; hint: string }[] = [
  {
    key: "autoReviewNewRepos",
    label: "Auto-review new repositories",
    hint: "Repositories the GitHub App gains access to start with auto-review on.",
  },
  {
    key: "reviewDrafts",
    label: "Review draft pull requests",
    hint: "Off: drafts wait until they are marked ready for review.",
  },
];
