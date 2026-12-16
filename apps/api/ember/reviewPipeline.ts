import { v } from "@freecorps/ember-server";
import { WorkflowManager } from "@freecorps/ember-workflows";
import { internal } from "./_generated/api";
import { components } from "./_generated/server";

export const workflow = new WorkflowManager(components.workflows);

/**
 * Durable staged review workflow (Epic 4).
 * Scaffold driver: transitions queued -> preparing -> completed until pipeline stages are implemented.
 */
export const runReview = workflow.define({
  args: { reviewId: v.id("reviews") },
  handler: async (step, { reviewId }) => {
    await step.runMutation(internal.reviews.markStatus, { reviewId, status: "preparing" });
    await step.runMutation(internal.reviews.markStatus, {
      reviewId,
      status: "completed",
      verdict: "comment",
    });
    return { ok: true };
  },
});
