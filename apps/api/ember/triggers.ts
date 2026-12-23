import { defineTriggers } from "./_generated/server";
import { onReviewChange } from "./rollups";

export default defineTriggers({ reviews: onReviewChange });
