import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";
import { ReviewStateBadge } from "@/components/reviews/review-badges";
import { ReviewDetailPanel } from "@/components/reviews/review-detail";
import type { ReviewDetail } from "@/components/reviews/types";
import { SessionContext } from "@/lib/session";
import { toReviewDetail, type LiveReviewDoc } from "@/lib/use-reviews-data";

afterEach(cleanup);

const doc: LiveReviewDoc = {
  _id: "r1",
  repoId: "p1",
  prNumber: 7,
  prTitle: "Drop an export",
  prAuthor: "dev",
  headSha: "a".repeat(40),
  trigger: "opened",
  status: "completed",
  verdict: "approve",
  filesChanged: 1,
  filesReviewed: 1,
  filesSkipped: 0,
  findingsPosted: 0,
  totalInputTokens: 0,
  totalCachedTokens: 0,
  totalOutputTokens: 0,
  totalReasoningTokens: 0,
  estimatedUsd: 0,
  estimatedPlanCredits: 0,
  startedAt: 1,
};
const packages: NonNullable<ReviewDetail["packages"]> = {
  status: "checked",
  breaks: [
    {
      index: 0,
      kind: "name",
      package: "@acme/lib",
      subpath: ".",
      name: "used",
      certain: true,
      path: "src/a.ts",
      line: 1,
      repositories: 1,
      uses: 12,
    },
  ],
  more: 0,
  unread: 0,
};

function banner(review: Partial<LiveReviewDoc>, extra: Partial<ReviewDetail> = {}) {
  cleanup();
  const detail = {
    ...toReviewDetail({ review: { ...doc, ...review }, parts: [], findings: [] }, "acme/lib"),
    ...extra,
  };
  render(
    <SessionContext.Provider value={{} as never}>
      <ReviewDetailPanel
        detail={detail}
        tab="diagnostics"
        onTabChange={() => undefined}
        onFeedback={async () => true}
      />
    </SessionContext.Provider>,
  );
  const text = screen.getByText(/files reviewed\./);
  const card = text.parentElement!;
  return { text: card.textContent, green: card.parentElement!.className.includes("bg-success") };
}

it("says approved only when GitHub got an approval", () => {
  const approved = { text: "Approved1 of 1 files reviewed. No changes requested.", green: true };
  const withheld = { text: "No issues found1 of 1 files reviewed. Not approved on GitHub.", green: false };
  expect(banner({ approvedOnGitHub: true, approvalWithheld: false })).toEqual(approved);
  expect(banner({ approvedOnGitHub: false })).toEqual(withheld);
  // Reviews from before `approvedOnGitHub`.
  expect(banner({ approvalWithheld: true })).toEqual(withheld);
  expect(banner({ approvalWithheld: false })).toEqual(approved);
  expect(banner({})).toEqual(approved);
  expect(banner({ verdict: "comment" }).text).toBe("Commented1 of 1 files reviewed.");
});

it("keeps green for an approval in the badge too", () => {
  const html = (approvalWithheld: boolean) =>
    render(<ReviewStateBadge review={{ status: "completed", verdict: "approve", approvalWithheld }} />).container
      .innerHTML;
  expect(html(false)).toContain("bg-success");
  expect(html(true)).not.toContain("bg-success");
});

it("warns next to the verdict about what other repositories lose", () => {
  const { text, green } = banner({ approvedOnGitHub: true }, { packages });
  expect(text).toContain("Approved");
  expect(text).toContain("1 removal may break other repositories.");
  expect(green).toBe(false);
  expect(banner({ approvedOnGitHub: true }, { packages: { ...packages, breaks: [] } }).green).toBe(true);
});
