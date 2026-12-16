import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval(
  "purge expired provisional child slots",
  { minutes: 1 },
  internal.childSlots.purgeExpired,
);
crons.interval(
  "reconcile expired invitations",
  { minutes: 10 },
  internal.invitations.reconcileExpired,
  {},
);
crons.interval("reconcile unanswered calls", { minutes: 1 }, internal.callExpiry.reconcileExpired);
crons.interval(
  "expire verified consent grants",
  { minutes: 1 },
  internal.consentExpiry.reconcileExpired,
  {},
);
crons.interval(
  "recover pending call shutdowns",
  { minutes: 1 },
  internal.callShutdown.recoverDue,
  {},
);

crons.interval(
  "recover pending handoff lobby closures",
  { minutes: 1 },
  internal.handoffClosure.recoverDue,
  {},
);

crons.interval(
  "recover pending chapter room provisioning",
  { minutes: 1 },
  internal.chapterProvision.recoverDue,
  {},
);

crons.interval(
  "recover pending chapter room shutdowns",
  { minutes: 1 },
  internal.chapterShutdown.recoverDue,
  {},
);

crons.interval(
  "recover pending chapter segment egress",
  { minutes: 1 },
  internal.chapterSegments.recoverDue,
  {},
);

crons.interval(
  "recover interrupted chapter recording permission intents",
  { minutes: 1 },
  internal.chapterRecording.recoverDue,
  {},
);

crons.interval(
  "recover chapter hard ends, checkpoints and turn deadlines",
  { minutes: 1 },
  internal.chapterTurns.recoverDue,
);

crons.interval(
  "recover pending chapter finalization",
  { minutes: 1 },
  internal.chapterFinalization.recoverDue,
  {},
);

crons.interval(
  "recover expired chapter composition leases",
  { minutes: 1 },
  internal.chapterComposition.recoverDue,
);

crons.interval(
  "recover unscheduled privacy exports",
  { minutes: 1 },
  internal.privacyExportRecovery.recoverDue,
);

crons.interval(
  "discover family Vault recounts",
  { minutes: 1 },
  internal.vaultReconciliation.discover,
);
crons.interval(
  "dispatch family Vault recounts",
  { minutes: 1 },
  internal.vaultReconciliation.dispatch,
);

crons.interval(
  "recover due account deletion preferences",
  { minutes: 1 },
  internal.accountDeletionJobs.recoverDue,
);

crons.interval(
  "recover due profile deletion chapters",
  { minutes: 1 },
  internal.profileDeletionJobs.recoverDue,
);

crons.interval(
  "purge expired verification receipts",
  { minutes: 1 },
  internal.recentAuthCleanup.purgeExpired,
);

export default crons;
