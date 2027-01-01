import { cronJobs } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

const crons = cronJobs({ shard: "global:main" });

// `weekEnd` in digestEmail.ts is this same minute.
crons.weekly("weekly digest", { dayOfWeek: 1, hour: 12 }, internal.digestEmail.startWeekly, {});

export default crons;
