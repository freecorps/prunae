import type { ReviewRow } from "@/components/reviews/types";

const ATTENTION_WINDOW_MS = 7 * 86_400_000;

/** Reviews of the last 7 days that asked for changes, stopped short (partial) or failed: newest first. */
export function attentionReviews(reviews: readonly ReviewRow[], now: number): ReviewRow[] {
  return reviews
    .filter(
      (r) =>
        r.startedAt >= now - ATTENTION_WINDOW_MS &&
        (r.status === "failed" || r.verdict === "request_changes" || r.verdict === "partial"),
    )
    .sort((a, b) => b.startedAt - a.startedAt);
}
