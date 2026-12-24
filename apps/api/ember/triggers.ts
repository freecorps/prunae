import { defineTriggers } from "./_generated/server";
import { onReviewChange } from "./rollups";

import { queueIntent } from "./intent";
import { queueRegressions } from "./regressionConsult";

export default defineTriggers({
  reviews(ctx, change) {
    onReviewChange(ctx, change);
    if (change.newDoc?.status === "completed" && change.oldDoc?.status !== "completed") {
      queueIntent(ctx, change.newDoc);
      queueRegressions(ctx, change.newDoc);
    }
  },
});
