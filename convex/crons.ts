import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval(
  "purge expired provisional child slots",
  { minutes: 1 },
  internal.childSlots.purgeExpired,
);

export default crons;
