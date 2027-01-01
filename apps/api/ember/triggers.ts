import { defineTriggers } from "./_generated/server";
import { onReviewChange } from "./rollups";

import { queueIntent } from "./intent";
import { queueRegressions } from "./regressionConsult";

import { forgetIndex } from "./codeIndex";
import { queuePackageCheck } from "./packageAlerts";
import { queueRepeats } from "./repeats";

export default defineTriggers({
  repositories(ctx, change) {
    // Every way a repository leaves (App uninstalled, access removed, moved to another organization) turns it off.
    if (change.oldDoc?.enabled && !change.newDoc?.enabled) forgetIndex(ctx, change.oldDoc._id);
  },
  reviews(ctx, change) {
    onReviewChange(ctx, change);
    if (change.newDoc?.status === "completed" && change.oldDoc?.status !== "completed") {
      queueIntent(ctx, change.newDoc);
      queueRegressions(ctx, change.newDoc);
      queuePackageCheck(ctx, change.newDoc);
      queueRepeats(ctx, change.newDoc);
    }
  },
});
