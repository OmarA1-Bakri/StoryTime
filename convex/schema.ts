import { FAMILY_TENANT_MIGRATION_VERSION } from "@storytime/validators";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { accountDeletionJobs } from "./lib/accountDeletionTables";
import { accountNotificationPreferences } from "./lib/accountSettings";
import { callReceiptTerminalOutcome } from "./lib/callNotificationReceipts";
import { callPushEnvironment, sealedCallPushDestination } from "./lib/callPushRegistration";
import { callCommand, callStatus } from "./lib/callState";
import { chapterCompositionTables } from "./lib/chapterCompositionTables";
import { chapterCreditTables } from "./lib/chapterCredits";
import { betaGrantTables } from "./lib/betaGrantTables";
import { chapterDeletionTables } from "./lib/chapterDeletionTables";
import { chapterFinalizationTables } from "./lib/chapterFinalizationTables";
import { chapterPurgeTables } from "./lib/chapterPurgeTables";
import { chapterRetentionTables } from "./lib/chapterRetentionTables";
import { chapterSegmentTables } from "./lib/chapterSegmentTables";
import { chapterSetupTables, setupSeed } from "./lib/chapterSetupTables";
import { chapterTurnProcessingJobs } from "./lib/chapterTurnProcessingTables";
import { chapterTurnTables } from "./lib/chapterTurnTables";
import { chapterVaultTables } from "./lib/chapterVaultTables";
import { childModeTables } from "./lib/childModeTables";
import { privacyExportTables } from "./lib/privacyExportTables";
import { chapterProcessorDeletionTargets } from "./lib/processorDeletionTables";
import { profileDeletionJobs } from "./lib/profileDeletionTables";
import { replayUsageTransfers } from "./lib/replayUsageTables";
import { vaultInventoryTables } from "./lib/vaultInventoryTables";

/**
 * The four private recording streams and their immutable provider events are owned by the segment
 * package. The versioned story-setup/baton state is owned by the setup package and the credit
 * hold/ledger state by the credits package. Their table definitions live with those functions and
 * are spread into the single canonical schema here so every module sees one generated data model.
 */
const packageTables = {
  accountDeletionJobs,
  profileDeletionJobs,
  ...childModeTables,
  ...chapterSegmentTables,
  chapterSegments: chapterSegmentTables.chapterSegments.index("by_chapter", ["chapter.chapterId"]),
  chapterRetentionJobs: chapterSegmentTables.chapterRetentionJobs
    .index("by_chapter", ["binding.chapterId"])
    .index("by_target", ["binding.environment", "binding.objectKey"]),
  ...chapterRetentionTables,
  ...chapterSetupTables,
  ...chapterTurnTables,
  chapterTurnJobs: chapterTurnProcessingJobs,
  ...chapterCreditTables,
  ...betaGrantTables,
  ...chapterDeletionTables,
  chapterProcessorDeletionTargets,
  ...chapterPurgeTables,
  ...chapterFinalizationTables,
  ...chapterCompositionTables,
  chapterCompositionWrites: chapterCompositionTables.chapterCompositionWrites.index("by_chapter", [
    "chapterId",
  ]),
  chapterReplayPublications: chapterCompositionTables.chapterReplayPublications
    .index("by_video_key", ["video.objectKey"])
    .index("by_captions_key", ["captions.objectKey"])
    .index("by_thumbnail_key", ["thumbnail.objectKey"]),
  ...chapterVaultTables,
  replayUsageTransfers,
  ...vaultInventoryTables,
  ...privacyExportTables,
  chapterPlaybackGrants: chapterVaultTables.chapterPlaybackGrants.index("by_chapter", [
    "chapterId",
  ]),
};

const ts = v.number();
const memberLossBinding = v.object({
  assignmentId: v.id("familyProfileAssignments"),
  memberUserId: v.id("users"),
  actorUserId: v.id("users"),
  revokedAt: ts,
});
const profileAge = v.union(v.literal("6-8"), v.literal("9-10"), v.literal("11-12"));
export const consentScope = v.union(
  v.literal("child_session"),
  v.literal("chapter_capture"),
  v.literal("submitted_turn_processing"),
  v.literal("private_replay"),
);
const consentSubject = {
  familyId: v.id("families"),
  profileId: v.optional(v.id("profiles")),
  slotId: v.optional(v.id("provisionalChildSlots")),
};
const consentEnvironment = v.union(v.literal("development"), v.literal("test"));
const grantFields = {
  ...consentSubject,
  schemaVersion: v.literal(1),
  previousGrantId: v.optional(v.id("consentGrants")),
  guardianAdultId: v.id("users"),
  environment: consentEnvironment,
  version: v.number(),
  updatedAt: ts,
};
const consentAttempt = {
  ...grantFields,
  configuration: v.object({
    noticeVersion: v.string(),
    termsVersion: v.string(),
    jurisdictionConfigVersion: v.string(),
    scopeVersion: v.string(),
    provider: v.object({
      mode: v.union(v.literal("mock"), v.literal("live")),
      providerId: v.string(),
      method: v.string(),
    }),
  }),
  scopes: v.array(consentScope),
  attemptId: v.string(),
  attemptExpiresAt: ts,
};
const consentEvidence = {
  ...consentAttempt,
  evidenceRef: v.string(),
  verifiedAt: ts,
  expiresAt: v.union(ts, v.null()),
};
const seed = v.object({
  character: v.string(),
  setting: v.string(),
  problem: v.string(),
  tone: v.string(),
  visualFormat: v.string(),
});
const adultLobbyParticipant = v.object({
  adultId: v.id("users"),
  deviceId: v.id("trustedDevices"),
  identity: v.string(),
  presence: v.optional(
    v.object({
      eventId: v.string(),
      connectionId: v.string(),
      kind: v.union(v.literal("joined"), v.literal("left")),
      occurredAt: ts,
    }),
  ),
});

export default defineSchema({
  users: defineTable({
    email: v.optional(v.string()),
    displayName: v.optional(v.string()),
    authSubject: v.optional(v.string()),
    authProvider: v.union(
      v.literal("apple"),
      v.literal("google"),
      v.literal("email"),
      v.literal("clerk"),
      v.literal("mock"),
    ),
    role: v.literal("adult"),
    status: v.union(v.literal("active"), v.literal("disabled"), v.literal("deleted")),
    identityStatus: v.optional(
      v.union(v.literal("active"), v.literal("disabled"), v.literal("deleted")),
    ),
    identityUpdatedAt: v.optional(ts),
    lastIdentityEventId: v.optional(v.string()),
    disabledAt: v.optional(ts),
    deletedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_email", ["email"])
    .index("by_auth_subject", ["authSubject"])
    .index("by_status", ["status"]),

  identitySyncEvents: defineTable({
    provider: v.literal("clerk"),
    eventId: v.string(),
    eventType: v.union(
      v.literal("user.created"),
      v.literal("user.updated"),
      v.literal("user.deleted"),
    ),
    userId: v.id("users"),
    outcome: v.union(v.literal("applied"), v.literal("stale"), v.literal("terminal")),
    occurredAt: ts,
    processedAt: ts,
  })
    .index("by_event_id", ["eventId"])
    .index("by_user", ["userId"]),

  trustedDevices: defineTable({
    adultUserId: v.id("users"),
    environment: v.union(
      v.literal("development"),
      v.literal("test"),
      v.literal("preview"),
      v.literal("production"),
    ),
    platform: v.union(v.literal("web"), v.literal("ios"), v.literal("android")),
    sessionBindingHash: v.string(),
    pushTokenRef: v.optional(v.string()),
    callPushDestination: v.optional(sealedCallPushDestination),
    lastCallPushRegistrationVersion: v.optional(v.number()),
    status: v.union(v.literal("active"), v.literal("revoked")),
    schemaVersion: v.literal(1),
    version: v.number(),
    lastSeenVersion: v.number(),
    createdAt: ts,
    lastSeenAt: ts,
    revokedAt: v.optional(ts),
  })
    .index("by_environment_binding", ["environment", "sessionBindingHash"])
    .index("by_adult_environment", ["adultUserId", "environment"])
    .index("by_adult_environment_status", ["adultUserId", "environment", "status"])
    .index("by_environment_push_ref", ["environment", "pushTokenRef"])
    .index("by_call_push_digest", ["callPushDestination.tokenDigest"]),

  accountNotificationPreferences,

  families: defineTable({
    ownerUserId: v.id("users"),
    status: v.union(
      v.literal("active"),
      v.literal("ownership_pending"),
      v.literal("deleting"),
      v.literal("deleted"),
    ),
    regionKey: v.string(),
    configVersion: v.number(),
    schemaVersion: v.literal(1),
    creationRequestId: v.string(),
    origin: v.union(v.literal("created"), v.literal("legacy_backfill")),
    deletedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_owner_status", ["ownerUserId", "status"])
    .index("by_owner_creation_request", ["ownerUserId", "creationRequestId"])
    .index("by_status", ["status"])
    .index("by_region_config_status", ["regionKey", "configVersion", "status"]),

  familyOwnershipResolutions: defineTable({
    familyId: v.id("families"),
    priorOwnerUserId: v.id("users"),
    reason: v.literal("clerk_owner_deleted"),
    status: v.literal("pending"),
    schemaVersion: v.literal(1),
    version: v.number(),
    providerDeletionEventId: v.optional(v.string()),
    providerDeletedAt: v.optional(ts),
    quarantinedAt: ts,
  })
    .index("by_family", ["familyId"])
    .index("by_prior_owner_status", ["priorOwnerUserId", "status"])
    .index("by_status", ["status"]),

  provisionalChildSlots: defineTable({
    familyId: v.id("families"),
    ownerUserId: v.id("users"),
    jurisdiction: v.string(),
    ageBand: v.union(v.literal("6-8"), v.literal("9-10")),
    schemaVersion: v.literal(1),
    createdAt: ts,
    expiresAt: ts,
  })
    .index("by_family_owner", ["familyId", "ownerUserId"])
    .index("by_owner_expiry", ["ownerUserId", "expiresAt"])
    .index("by_expiry", ["expiresAt"]),

  familyMembers: defineTable({
    familyId: v.id("families"),
    adultUserId: v.id("users"),
    role: v.union(v.literal("owner"), v.literal("guardian"), v.literal("approved_adult")),
    status: v.union(v.literal("active"), v.literal("revoked")),
    canInviteApprovedAdults: v.boolean(),
    schemaVersion: v.literal(1),
    policyVersion: v.literal(1),
    migrationVersion: v.literal(1),
    source: v.union(
      v.literal("created"),
      v.literal("legacy_backfill"),
      v.literal("accepted_invitation"),
    ),
    createdByUserId: v.id("users"),
    revokedByUserId: v.optional(v.id("users")),
    revokedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_family_adult", ["familyId", "adultUserId"])
    .index("by_family_role_status", ["familyId", "role", "status"])
    .index("by_adult_status", ["adultUserId", "status"]),

  familyProfileAssignments: defineTable({
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    memberId: v.id("familyMembers"),
    status: v.union(v.literal("active"), v.literal("revoked")),
    replayPermitted: v.boolean(),
    schemaVersion: v.literal(1),
    source: v.union(
      v.literal("created"),
      v.literal("legacy_backfill"),
      v.literal("accepted_invitation"),
    ),
    createdByUserId: v.id("users"),
    revokedByUserId: v.optional(v.id("users")),
    revokedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_profile_member", ["profileId", "memberId"])
    .index("by_member_status", ["memberId", "status"])
    .index("by_family_profile", ["familyId", "profileId"]),

  profiles: defineTable(
    v.union(
      v.object({
        familyId: v.optional(v.id("families")),
        tenantMigrationVersion: v.optional(v.number()),
        ownerUserId: v.id("users"),
        displayName: v.string(),
        ageBand: profileAge,
        avatarKey: v.optional(v.string()),
        replayAllowedForProfile: v.boolean(),
        status: v.union(v.literal("active"), v.literal("archived"), v.literal("deleted")),
        createdAt: ts,
        updatedAt: ts,
      }),
      v.object({
        familyId: v.id("families"),
        tenantMigrationVersion: v.literal(FAMILY_TENANT_MIGRATION_VERSION),
        ownerUserId: v.id("users"),
        displayName: v.literal(""),
        ageBand: v.null(),
        replayAllowedForProfile: v.literal(false),
        status: v.literal("archived"),
        createdAt: ts,
        updatedAt: ts,
      }),
    ),
  )
    .index("by_family_status", ["familyId", "status"])
    .index("by_owner", ["ownerUserId"])
    .index("by_owner_status", ["ownerUserId", "status"])
    .index("by_status", ["status"]),

  accessGrants: defineTable({
    profileId: v.id("profiles"),
    adultUserId: v.id("users"),
    role: v.union(
      v.literal("owner"),
      v.literal("co_parent"),
      v.literal("grandparent"),
      v.literal("guardian"),
    ),
    status: v.union(v.literal("active"), v.literal("invited"), v.literal("revoked")),
    invitedBy: v.optional(v.id("users")),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_profile", ["profileId"])
    .index("by_adult", ["adultUserId"])
    .index("by_adult_status", ["adultUserId", "status"])
    .index("by_profile_adult", ["profileId", "adultUserId"]),

  invitations: defineTable({
    environment: v.optional(v.union(v.literal("development"), v.literal("test"))),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    invitedUserId: v.id("users"),
    invitedByUserId: v.id("users"),
    role: v.literal("approved_adult"),
    status: v.union(
      v.literal("pending"),
      v.literal("accepted"),
      v.literal("declined"),
      v.literal("revoked"),
      v.literal("expired"),
      v.literal("superseded"),
    ),
    tokenHash: v.string(),
    expiresAt: ts,
    schemaVersion: v.literal(1),
    policyVersion: v.literal(1),
    version: v.number(),
    createdAt: ts,
    updatedAt: ts,
    acceptedAt: v.optional(ts),
    declinedAt: v.optional(ts),
    revokedAt: v.optional(ts),
    revokedByUserId: v.optional(v.id("users")),
    expiredAt: v.optional(ts),
    supersededAt: v.optional(ts),
    replacedInvitationId: v.optional(v.id("invitations")),
    replacementInvitationId: v.optional(v.id("invitations")),
    acceptedMembershipId: v.optional(v.id("familyMembers")),
    acceptedAssignmentId: v.optional(v.id("familyProfileAssignments")),
  })
    .index("by_token_hash", ["tokenHash"])
    .index("by_family_status", ["familyId", "status"])
    .index("by_profile_status", ["profileId", "status"])
    .index("by_family_profile_status_updated", ["familyId", "profileId", "status", "updatedAt"])
    .index("by_family_profile_issuer_status_updated", [
      "familyId",
      "profileId",
      "invitedByUserId",
      "status",
      "updatedAt",
    ])
    .index("by_invited_user_status", ["invitedUserId", "status"])
    .index("by_environment_invited_user_status", ["environment", "invitedUserId", "status"])
    .index("by_environment_invited_by_user_status", ["environment", "invitedByUserId", "status"])
    .index("by_profile_invited_user_status", ["profileId", "invitedUserId", "status"])
    .index("by_accepted_membership_status", ["acceptedMembershipId", "status"])
    .index("by_status_expires", ["status", "expiresAt"]),

  invitationCommandReceipts: defineTable({
    familyId: v.id("families"),
    actorUserId: v.id("users"),
    requestId: v.string(),
    profileId: v.id("profiles"),
    commandBinding: v.string(),
    result: v.union(
      v.object({
        action: v.literal("invitations:createInvitation"),
        invitationId: v.id("invitations"),
        status: v.literal("pending"),
        version: v.literal(1),
        expiresAt: ts,
      }),
      v.object({
        action: v.literal("invitations:revokeInvitation"),
        invitationId: v.id("invitations"),
        status: v.literal("revoked"),
        version: v.number(),
      }),
      v.object({
        action: v.literal("invitations:resendInvitation"),
        invitationId: v.id("invitations"),
        replacedInvitationId: v.id("invitations"),
        status: v.literal("pending"),
        version: v.literal(1),
        expiresAt: ts,
      }),
    ),
  }).index("by_family_actor_request", ["familyId", "actorUserId", "requestId"]),

  memberRemovalReceipts: defineTable({
    familyId: v.id("families"),
    actorUserId: v.id("users"),
    requestId: v.string(),
    profileId: v.id("profiles"),
    memberUserId: v.id("users"),
    assignmentId: v.id("familyProfileAssignments"),
    expectedUpdatedAt: ts,
    status: v.literal("revoked"),
    revokedAt: ts,
  }).index("by_family_actor_request", ["familyId", "actorUserId", "requestId"]),

  consentRecords: defineTable({
    userId: v.id("users"),
    profileId: v.optional(v.id("profiles")),
    status: v.union(
      v.literal("not_started"),
      v.literal("pending"),
      v.literal("verified"),
      v.literal("rejected"),
      v.literal("revoked"),
      v.literal("expired"),
    ),
    method: v.union(
      v.literal("mock"),
      v.literal("payment_card"),
      v.literal("government_id"),
      v.literal("platform_vpc"),
      v.literal("provider_hosted"),
    ),
    provider: v.union(
      v.literal("mock"),
      v.literal("stripe_identity"),
      v.literal("kws"),
      v.literal("other"),
    ),
    providerReference: v.optional(v.string()),
    noticeVersion: v.string(),
    privacyPolicyVersion: v.string(),
    termsVersion: v.string(),
    verifiedAt: v.optional(ts),
    revokedAt: v.optional(ts),
    expiresAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_user", ["userId"])
    .index("by_profile", ["profileId"])
    .index("by_status", ["status"]),

  noticeAcceptances: defineTable({
    userId: v.id("users"),
    noticeVersion: v.string(),
    privacyPolicyVersion: v.string(),
    termsVersion: v.string(),
    acceptedAt: ts,
  }).index("by_user_versions", ["userId", "noticeVersion", "privacyPolicyVersion", "termsVersion"]),

  consentGrants: defineTable(
    v.union(
      v.object({ ...grantFields, status: v.literal("NOT_STARTED") }),
      v.object({ ...consentAttempt, status: v.literal("PENDING") }),
      v.object({
        ...consentAttempt,
        status: v.literal("REJECTED"),
        reason: v.union(v.literal("provider_rejected"), v.literal("attempt_expired")),
      }),
      v.object({ ...consentEvidence, status: v.literal("VERIFIED") }),
      v.object({ ...consentEvidence, status: v.literal("SUPERSEDED") }),
      v.object({ ...consentEvidence, status: v.literal("EXPIRED") }),
      v.object({ ...consentEvidence, status: v.literal("REVOKED"), withdrawnAt: ts }),
    ),
  )
    .index("by_subject", ["familyId", "profileId", "slotId"])
    .index("by_environment_evidence_ref", ["environment", "evidenceRef"])
    .index("by_status_expiry", ["status", "expiresAt"]),

  consentCommandReceipts: defineTable({
    ...consentSubject,
    actorUserId: v.optional(v.id("users")),
    requestId: v.string(),
    fingerprint: v.string(),
    grantId: v.id("consentGrants"),
    appliedVersion: v.number(),
    createdAt: ts,
  }).index("by_subject_request", ["familyId", "profileId", "slotId", "actorUserId", "requestId"]),

  consentAuthorityLosses: defineTable({
    ...consentSubject,
    grantId: v.id("consentGrants"),
    grantVersion: v.number(),
    reason: v.union(v.literal("REVOKED"), v.literal("EXPIRED"), v.literal("SUPERSEDED")),
    createdAt: ts,
  }).index("by_grant_version", ["grantId", "grantVersion"]),

  /** Single-use SHA-256 digests of consumed ADR-031 proofs. Raw proofs are never persisted. */
  recentAuthReceipts: defineTable({
    digest: v.string(),
    expiresAt: ts,
    createdAt: ts,
  })
    .index("by_digest", ["digest"])
    .index("by_expires_at", ["expiresAt"]),

  profileActivationReceipts: defineTable({
    familyId: v.id("families"),
    actorUserId: v.id("users"),
    slotId: v.id("provisionalChildSlots"),
    grantId: v.id("consentGrants"),
    requestId: v.string(),
    fingerprint: v.string(),
    profileId: v.id("profiles"),
    grantVersion: v.number(),
    createdAt: ts,
  }).index("by_family_request", ["familyId", "requestId"]),

  campaigns: defineTable({
    ownerUserId: v.id("users"),
    profileId: v.id("profiles"),
    title: v.string(),
    status: v.union(
      v.literal("active"),
      v.literal("paused"),
      v.literal("completed"),
      v.literal("archived"),
      v.literal("deleted"),
    ),
    storySeed: v.optional(seed),
    campaignSummary: v.optional(v.string()),
    visualContinuityNotes: v.optional(v.string()),
    lastPlayedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_owner", ["ownerUserId"])
    .index("by_profile", ["profileId"])
    .index("by_status", ["status"]),

  sessions: defineTable({
    campaignId: v.id("campaigns"),
    profileId: v.id("profiles"),
    startedByUserId: v.id("users"),
    nearbyAdultUserId: v.optional(v.id("users")),
    status: v.string(),
    currentPhase: v.union(
      v.literal("waiting"),
      v.literal("adult_connect"),
      v.literal("handoff"),
      v.literal("setup"),
      v.literal("story"),
      v.literal("checkpoint"),
      v.literal("ending"),
      v.literal("done"),
    ),
    livekitRoomName: v.string(),
    activeSpeakerParticipantId: v.optional(v.string()),
    batonHolderParticipantId: v.optional(v.string()),
    checkpointIntervalMinutes: v.number(),
    nextCheckpointAt: v.optional(ts),
    startedAt: v.optional(ts),
    storyStartedAt: v.optional(ts),
    endedAt: v.optional(ts),
    failureReason: v.optional(v.string()),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_campaign", ["campaignId"])
    .index("by_profile", ["profileId"])
    .index("by_started_by", ["startedByUserId"])
    .index("by_status", ["status"])
    .index("by_room", ["livekitRoomName"]),

  callSessions: defineTable({
    schemaVersion: v.literal(1),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    chapterId: v.id("chapters"),
    environment: v.union(v.literal("development"), v.literal("test")),
    callerAdultId: v.id("users"),
    callerDeviceId: v.id("trustedDevices"),
    recipientAdultId: v.id("users"),
    recipientDeviceId: v.optional(v.id("trustedDevices")),
    consentGrantId: v.id("consentGrants"),
    consentGrantVersion: v.number(),
    // Approved catalogue option IDs for the new chapter's starting context. Purged with this call.
    continuationSeedOptionIds: v.optional(setupSeed),
    status: callStatus,
    open: v.boolean(),
    version: v.number(),
    authorityRevision: v.number(),
    // The cause survives dismissal. Each pending flag belongs to one of the two adult roles.
    childSafetyRequested: v.optional(v.literal(true)),
    callerSafetyAlertPending: v.optional(v.literal(true)),
    recipientSafetyAlertPending: v.optional(v.literal(true)),
    adultLobby: v.optional(
      v.object({
        roomName: v.string(),
        roomSid: v.string(),
        authorityRevision: v.number(),
        openedFromVersion: v.number(),
        openedAt: ts,
        remote: adultLobbyParticipant,
        nearby: adultLobbyParticipant,
        verification: v.optional(
          v.object({
            requestId: v.string(),
            version: v.number(),
            verifiedAt: ts,
            remoteEventId: v.string(),
            nearbyEventId: v.string(),
          }),
        ),
      }),
    ),
    /**
     * A fixed, persisted recovery window for exactly one signed connection loss during an active
     * recorded chapter. The call moves ACTIVE -> RECONNECTING when a required role has no current
     * signed connection; only that bound device may rejoin the exact persisted provider room. The
     * deadline never slides, is never extended by later events and expires into the recording stop
     * path. `lostParticipantSid` is retained so a rejoin can never republish the lost session.
     */
    reconnect: v.optional(
      v.object({
        startedAt: ts,
        deadlineAt: ts,
        role: v.union(v.literal("remote"), v.literal("child")),
        lostParticipantSid: v.string(),
        lostConnectionId: v.string(),
      }),
    ),
    expiresAt: ts,
    endedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_family_profile_open", ["familyId", "profileId", "open"])
    .index("by_profile_consent_open", [
      "familyId",
      "profileId",
      "consentGrantId",
      "consentGrantVersion",
      "open",
    ])
    .index("by_caller_open", ["callerAdultId", "open"])
    .index("by_recipient_open", ["recipientAdultId", "open"])
    .index("by_caller_safety_alert", ["environment", "callerAdultId", "callerSafetyAlertPending"])
    .index("by_recipient_safety_alert", [
      "environment",
      "recipientAdultId",
      "recipientSafetyAlertPending",
    ])
    .index("by_caller_device_open", ["callerDeviceId", "open"])
    .index("by_recipient_device_open", ["recipientDeviceId", "open"])
    .index("by_chapter", ["chapterId"])
    .index("by_status_expiry", ["status", "expiresAt"]),
  callShutdownIntents: defineTable({
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    consentAuthorityLossId: v.optional(v.id("consentAuthorityLosses")),
    memberLoss: v.optional(memberLossBinding),
    profileDeletionJobId: v.optional(v.id("profileDeletionJobs")),
    /**
     * A voluntary or infrastructure exit that already made the bound call terminal before any
     * recording authority existed. It is deliberately distinct from a consent-authority loss so
     * teardown can verify the exact terminal state without inventing loss evidence.
     */
    terminalExit: v.optional(
      v.object({
        status: v.union(v.literal("CANCELLED"), v.literal("FAILED")),
        version: v.number(),
        command: v.union(
          v.literal("cancel"),
          v.literal("fail"),
          v.literal("refuse"),
          v.literal("leave"),
        ),
        actorAdultId: v.id("users"),
        actorDeviceId: v.id("trustedDevices"),
      }),
    ),
    authorityRevision: v.number(),
    lobbyRoom: v.optional(v.object({ roomName: v.string(), roomSid: v.string() })),
    stopRecording: v.boolean(),
    status: v.union(
      v.literal("PENDING"),
      v.literal("RUNNING"),
      v.literal("COMPLETED"),
      v.literal("DEAD_LETTER"),
    ),
    attempt: v.number(),
    notBefore: ts,
    leaseExpiresAt: v.optional(ts),
    heartbeatAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_status_not_before", ["status", "notBefore"])
    .index("by_status_lease", ["status", "leaseExpiresAt"]),
  handoffClosureIntents: defineTable({
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    handoffId: v.id("recordingHandoffs"),
    callVersion: v.number(),
    authorityRevision: v.number(),
    originatingRevision: v.number(),
    roomName: v.string(),
    roomSid: v.string(),
    supervisorIdentity: v.string(),
    status: v.union(
      v.literal("PENDING"),
      v.literal("RUNNING"),
      v.literal("COMPLETED"),
      v.literal("DEAD_LETTER"),
    ),
    attempt: v.number(),
    notBefore: ts,
    leaseExpiresAt: v.optional(ts),
    heartbeatAt: v.optional(ts),
    roomAbsentConfirmedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_status_not_before", ["status", "notBefore"])
    .index("by_status_lease", ["status", "leaseExpiresAt"]),
  chapters: defineTable({
    schemaVersion: v.literal(1),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    status: v.union(
      v.literal("DRAFT"),
      v.literal("RECORDING_STARTING"),
      v.literal("SETUP_IN_PROGRESS"),
      v.literal("SEED_LOCKED"),
      v.literal("STORY_ACTIVE"),
      v.literal("CHECKPOINT"),
      v.literal("ENDING"),
      v.literal("PAUSING"),
      v.literal("FINALIZING"),
      v.literal("STOPPED"),
      v.literal("COMPOSING"),
      v.literal("READY"),
      v.literal("CANCELLED"),
      v.literal("RECOVERING"),
      v.literal("COMPOSITION_FAILED"),
      v.literal("FAILED_TERMINAL"),
      v.literal("DELETING"),
      v.literal("DELETED"),
    ),
    // Content-free numbering survives chapter purge so a deleted number is never reused.
    continuation: v.optional(v.object({ lineageKey: v.string(), chapterNumber: v.number() })),
    // Server time of the first authorized client report of playback progress.
    firstReplayReportedAt: v.optional(ts),
    // Absent on chapters with no observed delivery measurements.
    deliveryUsage: v.optional(
      v.object({
        tickets: v.number(),
        providerAccepted: v.number(),
        providerRejected: v.number(),
        unregistered: v.number(),
        unavailable: v.number(),
        foregroundAcks: v.number(),
        videoBytes: v.number(),
        captionsBytes: v.number(),
        thumbnailBytes: v.number(),
      }),
    ),
    version: v.number(),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_family_profile", ["familyId", "profileId"])
    .index("by_family_created", ["familyId", "createdAt"])
    .index("by_adventure_chapter", [
      "familyId",
      "profileId",
      "continuation.lineageKey",
      "continuation.chapterNumber",
    ]),
  callNotificationIntents: defineTable({
    callId: v.id("callSessions"),
    recipientAdultId: v.id("users"),
    status: v.union(
      v.literal("PENDING"),
      v.literal("DISPATCHING"),
      v.literal("DELIVERED"),
      v.literal("CLOSED"),
    ),
    deliveredDeviceIds: v.array(v.id("trustedDevices")),
    expiresAt: ts,
    updatedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_status_expiry", ["status", "expiresAt"]),
  callNotificationReceipts: defineTable({
    schemaVersion: v.literal(1),
    environment: callPushEnvironment,
    jobId: v.id("jobs"),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    bindingDigest: v.string(),
    version: v.number(),
    attempt: v.number(),
    notBefore: v.optional(ts),
    expiresAt: ts,
    state: v.union(
      v.object({
        kind: v.literal("pending"),
        ticketId: v.string(),
        pushTokenRef: v.string(),
        workerId: v.optional(v.string()),
      }),
      v.object({ kind: v.literal("terminal"), outcome: callReceiptTerminalOutcome }),
    ),
  })
    .index("by_job", ["jobId"])
    .index("by_environment_due", ["environment", "notBefore"])
    .index("by_call", ["callId"]),
  callCreateReceipts: defineTable({
    callerAdultId: v.id("users"),
    requestId: v.string(),
    callerDeviceId: v.id("trustedDevices"),
    callId: v.id("callSessions"),
    continuationFingerprint: v.optional(v.string()),
  })
    .index("by_caller_request", ["callerAdultId", "requestId"])
    .index("by_call", ["callId"]),
  callCommandReceipts: defineTable({
    callId: v.id("callSessions"),
    deviceId: v.optional(v.id("trustedDevices")),
    requestId: v.string(),
    command: callCommand,
    expectedVersion: v.number(),
    deliveredDeviceIds: v.optional(v.array(v.id("trustedDevices"))),
    status: callStatus,
    version: v.number(),
    authorityRevision: v.number(),
  }).index("by_call_device_request", ["callId", "deviceId", "requestId"]),
  adultLobbyExitReceipts: defineTable({
    callId: v.id("callSessions"),
    adultId: v.id("users"),
    deviceId: v.id("trustedDevices"),
    role: v.union(v.literal("remote"), v.literal("nearby")),
    requestId: v.string(),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    status: v.literal("CANCELLED"),
    version: v.number(),
    authorityRevision: v.number(),
    createdAt: ts,
  }).index("by_call_actor_request", ["callId", "adultId", "requestId"]),
  recordingAcceptances: defineTable({
    schemaVersion: v.literal(1),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    adultId: v.id("users"),
    deviceId: v.id("trustedDevices"),
    role: v.union(v.literal("remote"), v.literal("nearby")),
    noticeVersion: v.string(),
    authorityRevision: v.number(),
    lobbyOpenedFromVersion: v.optional(v.number()),
    status: v.union(v.literal("ACCEPTED"), v.literal("REFUSED"), v.literal("INVALIDATED")),
    version: v.number(),
    acceptedAt: v.optional(ts),
    refusedAt: v.optional(ts),
    invalidatedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_call_adult", ["callId", "adultId"])
    .index("by_chapter", ["chapterId"]),
  recordingHandoffs: defineTable({
    schemaVersion: v.literal(1),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    remoteAdultId: v.id("users"),
    nearbyAdultId: v.id("users"),
    supervisorDeviceId: v.id("trustedDevices"),
    consentGrantId: v.id("consentGrants"),
    consentGrantVersion: v.number(),
    noticeVersion: v.string(),
    authorityRevision: v.number(),
    callerConfirmed: v.boolean(),
    lobbyVerificationVersion: v.optional(v.number()),
    status: v.literal("COMMITTED"),
    version: v.literal(1),
    committedAt: ts,
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_chapter", ["chapterId"]),
  /**
   * Internal preparation record created only after a committed handoff and a provider-confirmed
   * exact adult-lobby closure. It persists the opaque, server-derived sequential participant
   * identities and the distinct chapter room name. It is not a token, recording grant, activation
   * or authority record; those remain later, separately gated transitions.
   */
  chapterMedia: defineTable({
    roomGeneration: v.optional(v.string()),
    schemaVersion: v.literal(1),
    environment: v.union(v.literal("development"), v.literal("test")),
    familyId: v.id("families"),
    profileId: v.id("profiles"),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    handoffId: v.id("recordingHandoffs"),
    closureIntentId: v.id("handoffClosureIntents"),
    consentGrantId: v.id("consentGrants"),
    consentGrantVersion: v.number(),
    callVersion: v.number(),
    authorityRevision: v.number(),
    lobbyRoomName: v.string(),
    lobbyRoomSid: v.string(),
    supervisorIdentity: v.string(),
    supervisorDepartedAt: ts,
    remoteParticipantId: v.string(),
    childParticipantId: v.string(),
    chapterRoomName: v.string(),
    status: v.literal("PREPARED"),
    version: v.literal(1),
    preparedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_chapter", ["chapterId"])
    .index("by_handoff", ["handoffId"])
    .index("by_room_name", ["chapterRoomName"]),
  /**
   * Durable, leased provisioning of the provider chapter room after the adult lobby closure has
   * been confirmed. It is deliberately separate from `chapterMedia`: `chapterMedia` retains the
   * immutable `PREPARED` authority binding, while this table records the attempt, the exact
   * provider SID and the fenced/terminal outcome. Neither table is a token, grant or activation.
   */
  chapterProvisionIntents: defineTable({
    environment: v.union(v.literal("development"), v.literal("test")),
    closureIntentId: v.id("handoffClosureIntents"),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    handoffId: v.id("recordingHandoffs"),
    /** Exact call command version captured when the closure completed. */
    callVersion: v.number(),
    /** Call authority revision at closure completion (the handoff revision plus one). */
    authorityRevision: v.number(),
    /** Committed handoff authority revision persisted on the provider binding. */
    handoffRevision: v.number(),
    consentGrantVersion: v.number(),
    supervisorIdentity: v.string(),
    operation: v.union(v.literal("prepare"), v.literal("verify"), v.literal("discard")),
    status: v.union(
      v.literal("PENDING"),
      v.literal("RUNNING"),
      v.literal("COMPLETED"),
      v.literal("DEAD_LETTER"),
    ),
    chapterRoomName: v.optional(v.string()),
    remoteParticipantId: v.optional(v.string()),
    childParticipantId: v.optional(v.string()),
    supervisorParticipantId: v.optional(v.string()),
    roomSid: v.optional(v.string()),
    roomGeneration: v.optional(v.string()),
    prepareAdmission: v.optional(
      v.object({
        attempt: v.number(),
        state: v.union(v.literal("READY"), v.literal("ADMITTED"), v.literal("FENCED")),
        binding: v.object({
          environment: v.union(v.literal("development"), v.literal("test")),
          callId: v.string(),
          chapterId: v.string(),
          authorityRevision: v.number(),
          chapterRoomName: v.string(),
          remoteParticipantId: v.string(),
          childParticipantId: v.string(),
          supervisorParticipantId: v.string(),
        }),
      }),
    ),
    settledPrepareReceipts: v.optional(
      v.array(
        v.object({
          attempt: v.number(),
          roomGeneration: v.string(),
          bindingDigest: v.string(),
          roomSid: v.string(),
        }),
      ),
    ),
    retiredRoomGenerations: v.optional(
      v.array(
        v.object({
          roomGeneration: v.string(),
          reason: v.union(v.literal("FENCED"), v.literal("DISCARDED")),
        }),
      ),
    ),
    fenceReason: v.optional(v.string()),
    terminalReason: v.optional(
      v.union(v.literal("attempts_exhausted"), v.literal("provider_invalid")),
    ),
    cleanup: v.optional(
      v.object({
        status: v.union(
          v.literal("PENDING"),
          v.literal("RUNNING"),
          v.literal("FAILED"),
          v.literal("RECONCILED"),
        ),
        attempt: v.number(),
        attemptLimit: v.number(),
        failure: v.optional(
          v.union(
            v.literal("unavailable"),
            v.literal("conflict"),
            v.literal("invalid"),
            v.literal("lease_expired"),
            v.literal("binding_unsafe"),
          ),
        ),
      }),
    ),
    /** Next eligible cleanup attempt or running cleanup lease expiry. */
    cleanupDueAt: v.optional(ts),
    attempt: v.number(),
    notBefore: ts,
    leaseExpiresAt: v.optional(ts),
    heartbeatAt: v.optional(ts),
    completedAt: v.optional(ts),
    reconciledAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_closure", ["closureIntentId"])
    .index("by_call", ["callId"])
    .index("by_chapter", ["chapterId"])
    .index("by_cleanup_due", ["cleanupDueAt"])
    .index("by_status_not_before", ["status", "notBefore"])
    .index("by_status_lease", ["status", "leaseExpiresAt"]),
  /**
   * Durable, leased teardown of exactly one completed and verified provider chapter room.
   *
   * The row is created in the same transaction that blocks chapter authority (cancellation, failure,
   * consent loss, bound-device loss, or guarded recovery). It retains the exact provider binding and
   * the original authority-loss evidence separately from transient operational failures. Only a
   * provider response confirming the exact room SID is absent sets `roomAbsentConfirmedAt`; a
   * timeout, expired lease, dead letter or removal attempt is never absence evidence. Completion
   * records provider room absence only and makes no recording-stopped claim.
   */
  chapterShutdownIntents: defineTable({
    environment: v.union(v.literal("development"), v.literal("test")),
    provisionIntentId: v.id("chapterProvisionIntents"),
    closureIntentId: v.id("handoffClosureIntents"),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    handoffId: v.id("recordingHandoffs"),
    /** Exact persisted provider binding; never derived from caller input. */
    chapterRoomName: v.string(),
    roomSid: v.string(),
    remoteParticipantId: v.string(),
    childParticipantId: v.string(),
    supervisorParticipantId: v.string(),
    /** Committed handoff authority revision persisted on the provider binding. */
    handoffRevision: v.number(),
    provisionedCallVersion: v.number(),
    provisionedAuthorityRevision: v.number(),
    /**
     * Why authority was lost. This immutable evidence survives every operational retry and terminal
     * state; it is never overwritten by a provider outcome.
     */
    authorityLoss: v.object({
      reason: v.union(
        v.literal("cancel"),
        v.literal("fail"),
        v.literal("consent"),
        v.literal("device"),
        v.literal("membership"),
        v.literal("profile_deletion"),
        v.literal("recovery"),
        v.literal("stop"),
      ),
      callVersion: v.number(),
      authorityRevision: v.number(),
      actorAdultId: v.optional(v.id("users")),
      actorDeviceId: v.optional(v.id("trustedDevices")),
      consentAuthorityLossId: v.optional(v.id("consentAuthorityLosses")),
      revokedDeviceId: v.optional(v.id("trustedDevices")),
      memberLoss: v.optional(memberLossBinding),
      profileDeletionJobId: v.optional(v.id("profileDeletionJobs")),
    }),
    /**
     * Captured separately from room absence. Recording is never inferred stopped from an absent
     * room; a true value requires independent reconciliation outside this intent.
     */
    recordingMayExist: v.boolean(),
    status: v.union(
      v.literal("PENDING"),
      v.literal("RUNNING"),
      v.literal("COMPLETED"),
      v.literal("DEAD_LETTER"),
    ),
    attempt: v.number(),
    /** Number of operator-authorized recovery windows; each resets the bounded attempt count. */
    recoveryCount: v.number(),
    notBefore: ts,
    leaseExpiresAt: v.optional(ts),
    heartbeatAt: v.optional(ts),
    lastFailure: v.optional(
      v.union(v.literal("invalid"), v.literal("conflict"), v.literal("unavailable")),
    ),
    terminalReason: v.optional(
      v.union(
        v.literal("attempts_exhausted"),
        v.literal("provider_invalid"),
        v.literal("provider_conflict"),
        v.literal("binding_invalid"),
        v.literal("authority_invalid"),
      ),
    ),
    roomAbsentConfirmedAt: v.optional(ts),
    completedAt: v.optional(ts),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_provision", ["provisionIntentId"])
    .index("by_call", ["callId"])
    .index("by_chapter", ["chapterId"])
    .index("by_status_not_before", ["status", "notBefore"])
    .index("by_status_lease", ["status", "leaseExpiresAt"]),
  /**
   * Current provider-backed chapter-room connection state, one row per LiveKit connection.
   *
   * Presence is provider evidence only: a row exists only after a signed participant event resolved
   * to the exact completed chapter room and the current call authority. It never advances the call
   * version, chapter, recording, token or authority state. `left` rows are retained (rather than
   * deleted) so a replayed or delayed join for a departed connection can never resurrect presence.
   * It is separate from `chapterPresenceEvents`, which keeps the immutable versioned event history.
   */
  chapterPresence: defineTable({
    schemaVersion: v.literal(1),
    environment: v.union(v.literal("development"), v.literal("test")),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    provisionIntentId: v.id("chapterProvisionIntents"),
    roomName: v.string(),
    roomSid: v.string(),
    /** Call command version and authority revision when this connection evidence was recorded. */
    callVersion: v.number(),
    authorityRevision: v.number(),
    role: v.union(v.literal("remote"), v.literal("child")),
    identity: v.string(),
    connectionId: v.string(),
    eventId: v.string(),
    kind: v.union(v.literal("joined"), v.literal("left")),
    occurredAt: ts,
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_room_connection", ["roomName", "connectionId"]),
  /**
   * Immutable, versioned provider event evidence for chapter-room presence.
   *
   * Every accepted join/leave is retained with the call version and authority revision under which
   * it was observed. The event ID index makes duplicate and replayed deliveries detectable across
   * connections and roles; the room index keeps the exact room incarnation the event belongs to.
   * These rows are internal evidence only and are never exposed by the chapter view.
   */
  chapterPresenceEvents: defineTable({
    schemaVersion: v.literal(1),
    environment: v.union(v.literal("development"), v.literal("test")),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    provisionIntentId: v.id("chapterProvisionIntents"),
    roomName: v.string(),
    roomSid: v.string(),
    callVersion: v.number(),
    authorityRevision: v.number(),
    role: v.union(v.literal("remote"), v.literal("child")),
    identity: v.string(),
    connectionId: v.string(),
    eventId: v.string(),
    kind: v.union(v.literal("joined"), v.literal("left")),
    occurredAt: ts,
    createdAt: ts,
  })
    .index("by_event", ["eventId"])
    .index("by_chapter", ["chapterId"])
    .index("by_room", ["roomName", "roomSid"]),
  /**
   * Durable announcement rounds for the chapter recording notice.
   *
   * A round is created only after both restricted chapter connections are present, current
   * recording authority still holds and the remote role explicitly begins. `boundaryVersion` is a
   * monotonic per-call round number: 0 means no round has ever begun, the first round is 1, and a
   * recovery round is always the previous maximum plus one. Acknowledgement never advances it, so
   * both roles acknowledge exactly one stable round. Rows are append-only: cancellation, expiry,
   * connection replacement or departure moves the current round to `RECOVERING` with a terminal
   * reason and leaves its acknowledgement evidence intact. Both acknowledgements mean only that
   * the announcement was seen and heard; this table is not a recording grant or activation.
   */
  chapterBoundaryRounds: defineTable({
    schemaVersion: v.literal(1),
    environment: v.union(v.literal("development"), v.literal("test")),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    handoffId: v.id("recordingHandoffs"),
    mediaId: v.id("chapterMedia"),
    provisionIntentId: v.id("chapterProvisionIntents"),
    /** Monotonic round number: 0 is never persisted, the first announcement is 1. */
    boundaryVersion: v.number(),
    /** Current call command and authority revisions captured when the round began. */
    callVersion: v.number(),
    authorityRevision: v.number(),
    noticeVersion: v.string(),
    phase: v.union(v.literal("ANNOUNCING"), v.literal("ACKNOWLEDGED"), v.literal("RECOVERING")),
    announcedByRole: v.literal("remote"),
    announcedByAdultId: v.id("users"),
    announcedByDeviceId: v.id("trustedDevices"),
    /** The exactly one signed current connection per role when the round began. */
    remoteConnectionId: v.string(),
    childConnectionId: v.string(),
    remoteAcknowledgedAt: v.optional(ts),
    remoteAckConnectionId: v.optional(v.string()),
    childAcknowledgedAt: v.optional(ts),
    childAckConnectionId: v.optional(v.string()),
    acknowledgedAt: v.optional(ts),
    /** Expiry applies to acknowledged evidence too; it is never recording duration. */
    expiresAt: ts,
    terminalAt: v.optional(ts),
    terminalReason: v.optional(
      v.union(
        v.literal("cancelled"),
        v.literal("expired"),
        v.literal("connection_lost"),
        v.literal("connection_replaced"),
      ),
    ),
    cancelledByRole: v.optional(v.union(v.literal("remote"), v.literal("child"))),
    cancelledByAdultId: v.optional(v.id("users")),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_call", ["callId"])
    .index("by_call_version", ["callId", "boundaryVersion"])
    .index("by_phase_expiry", ["phase", "expiresAt"]),
  /**
   * Idempotency receipts for announcement commands.
   *
   * One row per call, trusted device and request ID. A duplicate delivery returns the same current
   * announcement view only when the command, actor, connection, expected versions and round still
   * agree; anything else is refused. The receipt retains no notice content, room name, participant
   * identity or media material.
   */
  chapterBoundaryReceipts: defineTable({
    callId: v.id("callSessions"),
    adultId: v.id("users"),
    deviceId: v.id("trustedDevices"),
    participantSid: v.string(),
    requestId: v.string(),
    command: v.union(v.literal("begin"), v.literal("acknowledge"), v.literal("cancel")),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedBoundaryVersion: v.number(),
    resultCallVersion: v.number(),
    resultAuthorityRevision: v.number(),
    resultBoundaryVersion: v.number(),
    resultPhase: v.union(
      v.literal("waiting"),
      v.literal("available"),
      v.literal("announcing"),
      v.literal("acknowledged"),
      v.literal("recovering"),
    ),
    createdAt: ts,
  }).index("by_call_device_request", ["callId", "deviceId", "requestId"]),
  recordingCommandReceipts: defineTable({
    callId: v.id("callSessions"),
    actorUserId: v.id("users"),
    deviceId: v.id("trustedDevices"),
    requestId: v.string(),
    command: v.union(v.literal("accept"), v.literal("refuse"), v.literal("handoff")),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    noticeVersion: v.optional(v.string()),
    callerConfirmed: v.optional(v.boolean()),
    acceptanceId: v.optional(v.id("recordingAcceptances")),
    handoffId: v.optional(v.id("recordingHandoffs")),
    resultStatus: v.union(
      v.literal("ACCEPTED"),
      v.literal("REFUSED"),
      v.literal("HANDOFF_CONFIRMED"),
    ),
    resultCallVersion: v.number(),
    resultAuthorityRevision: v.number(),
    createdAt: ts,
  }).index("by_call_actor_request", ["callId", "actorUserId", "requestId"]),
  /**
   * One authorized recording attempt per call, created only after both current recording-notice
   * acknowledgements, both signed chapter connections and all current recording authority hold.
   *
   * `phase` is the lowercase user-visible lifecycle. `binding` is the exact persisted, verified
   * provider room binding; it is revalidated against the persisted media/provision chain on every
   * read or command, never trusted from a caller. `activation` and `revocation` are durable leased
   * provider intents: a timeout or unknown result is retried idempotently or compensated, and it is
   * never reported as a confirmed permission grant.
   */
  chapterRecordings: defineTable({
    schemaVersion: v.literal(1),
    callId: v.id("callSessions"),
    chapterId: v.id("chapters"),
    boundaryVersion: v.number(),
    phase: v.union(
      v.literal("starting"),
      v.literal("recording"),
      v.literal("degraded"),
      v.literal("recovering"),
      v.literal("stopping"),
      v.literal("stopped"),
    ),
    remoteParticipantSid: v.string(),
    childParticipantSid: v.string(),
    binding: v.object({
      environment: v.union(v.literal("development"), v.literal("test")),
      callId: v.string(),
      chapterId: v.string(),
      authorityRevision: v.number(),
      chapterRoomName: v.string(),
      roomSid: v.string(),
      remoteParticipantId: v.string(),
      childParticipantId: v.string(),
      supervisorParticipantId: v.string(),
    }),
    startedAt: ts,
    startCallVersion: v.number(),
    startAuthorityRevision: v.number(),
    stopRequestedAt: v.optional(ts),
    stoppedAt: v.optional(ts),
    /** Undefined until armed, null once finalization work is terminal. */
    finalizationDueAt: v.optional(v.union(ts, v.null())),
    degradedAt: v.optional(ts),
    version: v.number(),
    activation: v.object({
      requestId: v.string(),
      status: v.union(
        v.literal("pending"),
        v.literal("running"),
        v.literal("confirmed"),
        v.literal("failed"),
      ),
      attempt: v.number(),
      dueAt: ts,
      leaseUntil: v.optional(ts),
      confirmedAt: v.optional(ts),
      remoteParticipantSid: v.optional(v.string()),
      childParticipantSid: v.optional(v.string()),
      lastFailure: v.optional(
        v.union(v.literal("invalid"), v.literal("conflict"), v.literal("unavailable")),
      ),
      failedAt: v.optional(ts),
    }),
    revocation: v.optional(
      v.object({
        requestId: v.string(),
        status: v.union(
          v.literal("pending"),
          v.literal("running"),
          v.literal("confirmed"),
          v.literal("failed"),
        ),
        attempt: v.number(),
        dueAt: ts,
        leaseUntil: v.optional(ts),
        confirmedAt: v.optional(ts),
        lastFailure: v.optional(
          v.union(v.literal("invalid"), v.literal("conflict"), v.literal("unavailable")),
        ),
        failedAt: v.optional(ts),
      }),
    ),
  })
    .index("by_call", ["callId"])
    /** Signed chapter-media ingress resolves the exact recording by provider room incarnation. */
    .index("by_room", ["binding.chapterRoomName", "binding.roomSid"])
    /** Cron recovery scan for in-flight or interrupted recording permission work. */
    .index("by_phase", ["phase"])
    .index("by_phase_start", ["phase", "startedAt"])
    .index("by_phase_finalization_due", ["binding.environment", "phase", "finalizationDueAt"]),
  /**
   * Idempotency receipts for `chapterRecording:command`. A duplicate delivery returns the current
   * view only when the caller, command, connection and expected versions still agree with the
   * original receipt; anything else is refused. No room, participant or media detail is stored.
   */
  chapterRecordingReceipts: defineTable({
    callId: v.id("callSessions"),
    adultId: v.id("users"),
    deviceId: v.id("trustedDevices"),
    participantSid: v.string(),
    requestId: v.string(),
    command: v.union(v.literal("start"), v.literal("stop"), v.literal("help")),
    expectedCallVersion: v.number(),
    expectedAuthorityRevision: v.number(),
    expectedBoundaryVersion: v.number(),
    resultCallVersion: v.number(),
    resultAuthorityRevision: v.number(),
    resultBoundaryVersion: v.number(),
    resultPhase: v.union(
      v.literal("off"),
      v.literal("starting"),
      v.literal("recording"),
      v.literal("degraded"),
      v.literal("recovering"),
      v.literal("stopping"),
      v.literal("stopped"),
    ),
    resultActiveStreams: v.number(),
    createdAt: ts,
  }).index("by_call_device_request", ["callId", "deviceId", "requestId"]),
  presence: defineTable({
    sessionId: v.id("sessions"),
    userId: v.optional(v.id("users")),
    profileId: v.optional(v.id("profiles")),
    participantId: v.string(),
    participantType: v.union(
      v.literal("remote_adult"),
      v.literal("nearby_adult"),
      v.literal("young_participant"),
      v.literal("egress"),
      v.literal("system"),
    ),
    displayName: v.string(),
    status: v.union(
      v.literal("waiting"),
      v.literal("connected"),
      v.literal("handoff"),
      v.literal("in_story"),
      v.literal("audio_fallback"),
      v.literal("left"),
    ),
    lastSeenAt: ts,
  })
    .index("by_session", ["sessionId"])
    .index("by_participant", ["participantId"])
    .index("by_profile", ["profileId"]),

  storyChoices: defineTable({
    sessionId: v.id("sessions"),
    campaignId: v.id("campaigns"),
    profileId: v.id("profiles"),
    roundIndex: v.number(),
    category: v.union(
      v.literal("character"),
      v.literal("setting"),
      v.literal("problem"),
      v.literal("tone"),
      v.literal("visual_format"),
    ),
    options: v.array(v.string()),
    selectedValue: v.optional(v.string()),
    selectedByParticipantId: v.optional(v.string()),
    lockedAt: v.optional(ts),
    createdAt: ts,
  })
    .index("by_session", ["sessionId"])
    .index("by_campaign", ["campaignId"])
    .index("by_profile", ["profileId"]),

  turns: defineTable({
    sessionId: v.id("sessions"),
    campaignId: v.id("campaigns"),
    turnIndex: v.number(),
    speakerParticipantId: v.string(),
    speakerRole: v.union(v.literal("remote_adult"), v.literal("young_participant")),
    status: v.string(),
    rawAudioAssetId: v.optional(v.id("assets")),
    transcript: v.optional(v.string()),
    transcriptConfidence: v.optional(v.number()),
    storyBeat: v.optional(v.string()),
    caption: v.optional(v.string()),
    imagePrompt: v.optional(v.string()),
    imageAssetId: v.optional(v.id("assets")),
    nextTurnPrompt: v.optional(v.string()),
    safetyStatus: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("modified"),
      v.literal("blocked"),
    ),
    videoTimestampMs: v.optional(v.number()),
    errorCode: v.optional(v.string()),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_session", ["sessionId"])
    .index("by_campaign", ["campaignId"]),

  recordings: defineTable({
    sessionId: v.id("sessions"),
    campaignId: v.id("campaigns"),
    profileId: v.id("profiles"),
    ownerUserId: v.id("users"),
    status: v.string(),
    egressIds: v.array(v.string()),
    rawTrackAssetIds: v.array(v.id("assets")),
    finalVideoAssetId: v.optional(v.id("assets")),
    thumbnailAssetId: v.optional(v.id("assets")),
    durationSeconds: v.optional(v.number()),
    storageBytes: v.optional(v.number()),
    startedAt: v.optional(ts),
    stoppedAt: v.optional(ts),
    readyAt: v.optional(ts),
    failureReason: v.optional(v.string()),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_session", ["sessionId"])
    .index("by_campaign", ["campaignId"])
    .index("by_profile", ["profileId"])
    .index("by_owner", ["ownerUserId"])
    .index("by_status", ["status"]),

  compositionEvents: defineTable({
    sessionId: v.id("sessions"),
    recordingId: v.optional(v.id("recordings")),
    eventType: v.string(),
    actorParticipantId: v.optional(v.string()),
    timestampMs: v.number(),
    wallClockTime: ts,
    payload: v.any(),
    createdAt: ts,
  })
    .index("by_session", ["sessionId"])
    .index("by_recording", ["recordingId"])
    .index("by_session_timestamp", ["sessionId", "timestampMs"]),

  compositionJobs: defineTable({
    sessionId: v.id("sessions"),
    recordingId: v.id("recordings"),
    status: v.union(
      v.literal("queued"),
      v.literal("processing"),
      v.literal("ready"),
      v.literal("failed"),
      v.literal("cancelled"),
    ),
    attemptCount: v.number(),
    lastError: v.optional(v.string()),
    outputAssetId: v.optional(v.id("assets")),
    queuedAt: ts,
    startedAt: v.optional(ts),
    finishedAt: v.optional(ts),
    updatedAt: ts,
  })
    .index("by_status", ["status"])
    .index("by_recording", ["recordingId"]),

  assets: defineTable({
    ownerUserId: v.id("users"),
    profileId: v.optional(v.id("profiles")),
    sessionId: v.optional(v.id("sessions")),
    recordingId: v.optional(v.id("recordings")),
    type: v.string(),
    storageProvider: v.union(v.literal("r2"), v.literal("local")),
    bucket: v.string(),
    key: v.string(),
    mimeType: v.string(),
    sizeBytes: v.optional(v.number()),
    checksum: v.optional(v.string()),
    access: v.literal("private"),
    status: v.union(
      v.literal("uploading"),
      v.literal("ready"),
      v.literal("failed"),
      v.literal("deleted"),
    ),
    createdAt: ts,
    updatedAt: ts,
  })
    .index("by_owner", ["ownerUserId"])
    .index("by_session", ["sessionId"])
    .index("by_recording", ["recordingId"])
    .index("by_key", ["bucket", "key"])
    .index("by_profile", ["profileId"]),

  storageUsage: defineTable({
    userId: v.id("users"),
    usedBytes: v.number(),
    limitBytes: v.number(),
    lastCalculatedAt: ts,
    createdAt: ts,
    updatedAt: ts,
  }).index("by_user", ["userId"]),
  entitlements: defineTable({
    userId: v.id("users"),
    plan: v.union(v.literal("free"), v.literal("family"), v.literal("pro"), v.literal("vault")),
    storageLimitBytes: v.number(),
    weeklyAdventureCredits: v.number(),
    remainingAdventureCredits: v.number(),
    visualTier: v.union(
      v.literal("basic"),
      v.literal("standard"),
      v.literal("premium"),
      v.literal("best"),
    ),
    canDownload: v.boolean(),
    canCloudBackup: v.boolean(),
    canRemaster: v.boolean(),
    active: v.boolean(),
    provider: v.union(
      v.literal("mock"),
      v.literal("revenuecat"),
      v.literal("stripe"),
      v.literal("manual"),
    ),
    providerCustomerId: v.optional(v.string()),
    renewalAt: v.optional(ts),
    updatedAt: ts,
  }).index("by_user", ["userId"]),
  usageLedger: defineTable({
    userId: v.id("users"),
    profileId: v.optional(v.id("profiles")),
    sessionId: v.optional(v.id("sessions")),
    type: v.string(),
    quantity: v.number(),
    estimatedCostUsd: v.optional(v.number()),
    provider: v.optional(v.string()),
    createdAt: ts,
  })
    .index("by_user", ["userId"])
    .index("by_session", ["sessionId"])
    .index("by_profile", ["profileId"]),
  safetyEvents: defineTable({
    sessionId: v.optional(v.id("sessions")),
    turnId: v.optional(v.id("turns")),
    userId: v.optional(v.id("users")),
    profileId: v.optional(v.id("profiles")),
    type: v.string(),
    severity: v.union(v.literal("low"), v.literal("medium"), v.literal("high")),
    action: v.union(v.literal("allowed"), v.literal("modified"), v.literal("blocked")),
    reason: v.string(),
    createdAt: ts,
  })
    .index("by_session", ["sessionId"])
    .index("by_profile", ["profileId"])
    .index("by_turn", ["turnId"]),
  dataRemovalRequests: defineTable({
    requestedByUserId: v.id("users"),
    profileId: v.optional(v.id("profiles")),
    sessionId: v.optional(v.id("sessions")),
    recordingId: v.optional(v.id("recordings")),
    status: v.union(
      v.literal("requested"),
      v.literal("processing"),
      v.literal("completed"),
      v.literal("failed"),
    ),
    scope: v.union(
      v.literal("recording"),
      v.literal("session"),
      v.literal("profile"),
      v.literal("account"),
    ),
    requestedAt: ts,
    completedAt: v.optional(ts),
    lastError: v.optional(v.string()),
  })
    .index("by_requester", ["requestedByUserId"])
    .index("by_requester_scope", ["requestedByUserId", "scope"])
    .index("by_profile_status", ["profileId", "status"])
    .index("by_profile_scope_status", ["profileId", "scope", "status"])
    .index("by_status", ["status"]),
  auditLogs: defineTable({
    actorUserId: v.optional(v.id("users")),
    action: v.string(),
    targetType: v.string(),
    targetId: v.optional(v.string()),
    metadata: v.optional(v.any()),
    createdAt: ts,
  })
    .index("by_actor", ["actorUserId"])
    .index("by_target", ["targetType", "targetId"]),
  analytics: defineTable({
    userId: v.optional(v.id("users")),
    sessionId: v.optional(v.id("sessions")),
    eventName: v.string(),
    payload: v.optional(v.any()),
    createdAt: ts,
  })
    .index("by_event", ["eventName"])
    .index("by_session", ["sessionId"]),
  ...packageTables,
});
