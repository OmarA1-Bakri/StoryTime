import { FAMILY_TENANT_MIGRATION_VERSION, type FamilyCapability } from "@storytime/validators";
import { makeFunctionReference, type PaginationOptions } from "convex/server";
import { ConvexError } from "convex/values";
import {
  CHAPTER_PLAYBACK_TTL_MS,
  CHAPTER_VAULT_MAX_PAGE_SIZE,
  type ChapterPlaybackRequest,
  type ChapterVaultEntry,
  type ChapterVaultScope,
  type ChapterVaultStorage,
} from "../../packages/validators/src/chapterVault";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireFamilyCapability } from "../guards";
import {
  adultBetaActorAllowed,
  adultBetaParticipantsAllowed,
  readAdultBetaPolicy,
} from "./adultBeta";
import { actingAdultDevice } from "./calls";
import { hasChapterDeletion, resolveFamilyChapterEntitlement } from "./chapterCredits";
import { readProfileConsentAuthority } from "./consentGrants";
import { DomainError } from "./errors";
import { publicationObjects } from "./vaultInventory";

type Context = QueryCtx | MutationCtx;
type Chapter = Doc<"chapters">;
type Publication = Doc<"chapterReplayPublications">;
type Grant = Doc<"chapterPlaybackGrants">;
type VaultCapability = Extract<
  FamilyCapability,
  "vault:view" | "replays:view" | "chapters:delete_request"
>;
type Scope = { familyId: Id<"families">; profileId?: Id<"profiles"> };

const expireGrant = makeFunctionReference<"mutation", { grantId: Id<"chapterPlaybackGrants"> }>(
  "chapterVault:expirePlaybackGrant",
);
const visibleStatuses = new Set<Chapter["status"]>([
  "FINALIZING",
  "RECOVERING",
  "STOPPED",
  "COMPOSING",
  "COMPOSITION_FAILED",
  "READY",
  "DELETING",
]);

const noStorage = { usedBytes: null, limitBytes: null, calculatedAt: null };
const maxStoragePublications = 250;
const playbackRenewalWindowMs = 30_000;

function deny(code: "vault_access_denied" | "vault_page_invalid" = "vault_access_denied"): never {
  throw new ConvexError({ code });
}

function isAccessError(error: unknown) {
  return (
    error instanceof DomainError ||
    error instanceof ConvexError ||
    (error instanceof Error && error.message === "family_owner_invariant_broken")
  );
}

function accountRemoval(ctx: Context, adultUserId: Id<"users">) {
  return ctx.db
    .query("dataRemovalRequests")
    .withIndex("by_requester_scope", (q) =>
      q.eq("requestedByUserId", adultUserId).eq("scope", "account"),
    )
    .first();
}

async function adultSession(ctx: Context) {
  const configured = process.env.APP_ENV;
  if (configured !== "development" && configured !== "test") deny();
  const environment: Grant["environment"] = configured;
  const { adult, device } = await actingAdultDevice(ctx, environment).catch((error: unknown) => {
    if (isAccessError(error)) deny();
    throw error;
  });
  const [removal, calls] = await Promise.all([
    accountRemoval(ctx, adult._id),
    ctx.db
      .query("callSessions")
      .withIndex("by_recipient_device_open", (q) =>
        q.eq("recipientDeviceId", device._id).eq("open", true),
      )
      .take(2),
  ]);
  if (removal || calls.length > 1) deny();
  const call = calls[0];
  if (call) {
    const committedHandoff = await ctx.db
      .query("recordingHandoffs")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .first();
    if (
      committedHandoff ||
      call.status === "HANDOFF_CONFIRMED" ||
      call.status === "ACTIVE" ||
      call.status === "RECONNECTING"
    ) {
      deny();
    }
  }
  return { adult, device, environment };
}

type AdultSession = Awaited<ReturnType<typeof adultSession>>;

export async function optionalAdultSession(ctx: Context) {
  try {
    return await adultSession(ctx);
  } catch (error) {
    if (isAccessError(error)) return null;
    throw error;
  }
}

async function admittedVaultSession(ctx: Context, now: number) {
  const policy = readAdultBetaPolicy(now);
  if (policy.mode === "denied") return null;
  const session = await optionalAdultSession(ctx);
  if (!session || !(await adultBetaActorAllowed(ctx, session.adult._id, policy))) return null;
  return { ...session, policy };
}

type AdmittedSession = NonNullable<Awaited<ReturnType<typeof admittedVaultSession>>>;

function admittedVaultScope({ policy }: AdmittedSession, scope: Scope) {
  return (
    policy.mode === "local" ||
    (scope.familyId === policy.familyId &&
      (scope.profileId === undefined || scope.profileId === policy.syntheticProfileId))
  );
}

export async function scopeAuthority(
  ctx: Context,
  session: AdultSession,
  scope: Scope,
  capability: VaultCapability,
  recentAuthenticationVerified?: true,
) {
  const profile = scope.profileId === undefined ? null : await ctx.db.get(scope.profileId);
  if (
    scope.profileId !== undefined &&
    (!profile ||
      profile._id !== scope.profileId ||
      profile.familyId !== scope.familyId ||
      profile.status !== "active" ||
      profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION)
  ) {
    return null;
  }
  try {
    return await requireFamilyCapability(ctx, scope.familyId, capability, {
      authenticatedUser: session.adult,
      profileId: profile?._id,
      profileOwnerUserId: profile?.ownerUserId,
      recentAuthenticationVerified,
    });
  } catch (error) {
    if (isAccessError(error)) return null;
    throw error;
  }
}

export async function listVaultScopes(ctx: QueryCtx): Promise<ChapterVaultScope[]> {
  const session = await admittedVaultSession(ctx, Date.now());
  if (!session) deny();
  const memberships = await ctx.db
    .query("familyMembers")
    .withIndex("by_adult_status", (q) =>
      q.eq("adultUserId", session.adult._id).eq("status", "active"),
    )
    .collect();
  const scopes: ChapterVaultScope[] = [];
  for (const member of memberships) {
    if (member.role === "owner") {
      const scope = { familyId: member.familyId };
      if (
        admittedVaultScope(session, scope) &&
        (await scopeAuthority(ctx, session, scope, "vault:view"))
      ) {
        scopes.push(scope);
      }
    }
    if (member.role === "guardian") {
      const assignments = await ctx.db
        .query("familyProfileAssignments")
        .withIndex("by_member_status", (q) => q.eq("memberId", member._id).eq("status", "active"))
        .collect();
      for (const assignment of assignments) {
        const scope = { familyId: member.familyId, profileId: assignment.profileId };
        if (
          admittedVaultScope(session, scope) &&
          (await scopeAuthority(ctx, session, scope, "vault:view"))
        ) {
          scopes.push(scope);
        }
      }
    }
  }
  return scopes;
}

function safeInteger(value: number, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum;
}

async function chapterCall(ctx: Context, session: AdmittedSession, chapter: Chapter, now: number) {
  const rows = await ctx.db
    .query("callSessions")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const call = rows[0];
  return rows.length === 1 &&
    call.environment === session.environment &&
    call.familyId === chapter.familyId &&
    call.profileId === chapter.profileId &&
    adultBetaParticipantsAllowed(call, now)
    ? call
    : null;
}

async function readyPublication(ctx: Context, chapter: Chapter, call: Doc<"callSessions">) {
  if (chapter.status !== "READY" || call.open || call.status !== "ENDED") return null;
  const rows = await ctx.db
    .query("chapterReplayPublications")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(2);
  const publication = rows[0];
  if (
    rows.length !== 1 ||
    publication.environment !== call.environment ||
    publication.callId !== call._id ||
    publication.familyId !== chapter.familyId ||
    publication.profileId !== chapter.profileId ||
    publication.chapterVersion !== chapter.version ||
    !safeInteger(publication.durationMs, 1) ||
    !safeInteger(publication.captionCueCount)
  ) {
    return null;
  }
  const objects = publicationObjects(publication);
  return objects ? { publication, objects } : null;
}

async function privateReplayAllowed(ctx: Context, chapter: Chapter, now: number) {
  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId: chapter.familyId, profileId: chapter.profileId },
    ["private_replay"],
    now,
  );
  return consent.allowed;
}

async function vaultEntry(
  ctx: Context,
  session: AdmittedSession,
  chapter: Chapter,
  now: number,
): Promise<ChapterVaultEntry | null> {
  if (!visibleStatuses.has(chapter.status) || !admittedVaultScope(session, chapter)) return null;
  const authority = await scopeAuthority(ctx, session, chapter, "vault:view");
  if (!authority) return null;
  const fields = {
    chapterId: chapter._id,
    profileId: chapter.profileId,
    createdAt: chapter.createdAt,
    updatedAt: chapter.updatedAt,
  };
  if (chapter.status === "DELETING") return { ...fields, status: "DELETING", replay: null };
  const call = await chapterCall(ctx, session, chapter, now);
  if (!call) return null;
  if (await hasChapterDeletion(ctx, call, authority.family.ownerUserId)) {
    return { ...fields, status: "DELETING", replay: null };
  }
  if (!(await privateReplayAllowed(ctx, chapter, now))) return null;
  if (chapter.status === "RECOVERING" || chapter.status === "COMPOSITION_FAILED") {
    return { ...fields, status: "RECOVERABLE_FAILURE", replay: null };
  }
  if (chapter.status !== "READY") return { ...fields, status: "PROCESSING", replay: null };
  const replay = await readyPublication(ctx, chapter, call);
  if (!replay) return { ...fields, status: "RECOVERABLE_FAILURE", replay: null };
  const { publication, objects } = replay;
  return {
    ...fields,
    status: "READY",
    replay: {
      durationMs: publication.durationMs,
      captionCueCount: publication.captionCueCount,
      sizeBytes: objects.sizeBytes,
      canPlay: Boolean(await scopeAuthority(ctx, session, chapter, "replays:view")),
    },
  };
}

export async function listVaultChapters(
  ctx: QueryCtx,
  scope: Scope,
  { numItems, cursor }: PaginationOptions,
  now: number,
) {
  if (!safeInteger(numItems, 1) || numItems > CHAPTER_VAULT_MAX_PAGE_SIZE)
    deny("vault_page_invalid");
  const session = await admittedVaultSession(ctx, now);
  if (
    !session ||
    !admittedVaultScope(session, scope) ||
    !(await scopeAuthority(ctx, session, scope, "vault:view"))
  )
    deny();
  const profileId =
    session.policy.mode === "hosted"
      ? ctx.db.normalizeId("profiles", session.policy.syntheticProfileId)
      : scope.profileId;
  if (profileId === null) deny();
  const chapters = ctx.db.query("chapters");
  const indexed = profileId
    ? chapters.withIndex("by_family_profile", (q) =>
        q.eq("familyId", scope.familyId).eq("profileId", profileId),
      )
    : chapters.withIndex("by_family_created", (q) => q.eq("familyId", scope.familyId));
  const result = await indexed
    .order("desc")
    .paginate({ numItems, cursor, maximumRowsRead: numItems });
  const entries = await Promise.all(
    result.page.map((chapter) => vaultEntry(ctx, session, chapter, now)),
  );
  return {
    page: entries.filter((entry): entry is ChapterVaultEntry => entry !== null),
    continueCursor: result.continueCursor,
    isDone: result.isDone,
  };
}

export async function readVaultChapter(ctx: QueryCtx, chapterId: Id<"chapters">, now: number) {
  const session = await admittedVaultSession(ctx, now);
  if (!session) return null;
  const chapter = await ctx.db.get(chapterId);
  return chapter ? vaultEntry(ctx, session, chapter, now) : null;
}

export async function readVaultStorage(
  ctx: QueryCtx,
  familyId: Id<"families">,
  now: number,
): Promise<ChapterVaultStorage> {
  const session = await admittedVaultSession(ctx, now);
  const scope = { familyId };
  if (!session || !admittedVaultScope(session, scope)) deny();
  const authority = await scopeAuthority(ctx, session, scope, "vault:view");
  if (!authority || authority.member.role !== "owner") deny();
  if (session.policy.mode === "hosted") return noStorage;
  return readFamilyVaultStorage(ctx, authority.family, session.environment, now);
}

async function readVerifiedStorageUsage(
  ctx: Context,
  familyId: Id<"families">,
  environment: Publication["environment"],
  now: number,
) {
  const inventories = await ctx.db
    .query("vaultInventories")
    .withIndex("by_family_environment", (q) =>
      q.eq("familyId", familyId).eq("environment", environment),
    )
    .take(2);
  if (inventories.length !== 1) return null;
  const { schemaVersion, generation, snapshot } = inventories[0];
  if (
    schemaVersion !== 1 ||
    !safeInteger(generation) ||
    !snapshot ||
    snapshot.generation !== generation ||
    !safeInteger(snapshot.usedBytes) ||
    !safeInteger(snapshot.calculatedAt) ||
    snapshot.calculatedAt > now
  ) {
    return null;
  }
  return { usedBytes: snapshot.usedBytes, calculatedAt: snapshot.calculatedAt };
}

async function readStorageUsage(
  ctx: Context,
  familyId: Id<"families">,
  environment: Publication["environment"],
  now: number,
) {
  const publications = await ctx.db
    .query("chapterReplayPublications")
    .withIndex("by_family_environment", (q) =>
      q.eq("familyId", familyId).eq("environment", environment),
    )
    .take(maxStoragePublications + 1);
  if (publications.length > maxStoragePublications) {
    return readVerifiedStorageUsage(ctx, familyId, environment, now);
  }
  const chapterIds = new Set<Id<"chapters">>();
  let usedBytes = 0;
  // Quarantine changes access immediately. The committed reference still counts until it is removed.
  for (const publication of publications) {
    const objects = publicationObjects(publication);
    if (!objects || chapterIds.has(publication.chapterId)) {
      return null;
    }
    chapterIds.add(publication.chapterId);
    usedBytes += objects.sizeBytes;
  }
  return safeInteger(usedBytes) ? { usedBytes, calculatedAt: now } : null;
}

/** Internal accounting for a family whose authority the caller has already resolved. */
export async function readFamilyVaultStorage(
  ctx: Context,
  family: Doc<"families">,
  environment: Publication["environment"],
  now: number,
): Promise<ChapterVaultStorage> {
  const usage = await readStorageUsage(ctx, family._id, environment, now);
  if (!usage) return noStorage;

  const entitlement = await resolveFamilyChapterEntitlement(
    ctx,
    { familyId: family._id, ownerUserId: family.ownerUserId, environment },
    now,
  );
  const storageLimitBytes = entitlement?.storageLimitBytes;
  return {
    ...usage,
    limitBytes:
      typeof storageLimitBytes === "number" && safeInteger(storageLimitBytes, 1)
        ? storageLimitBytes
        : null,
  };
}

async function replayAuthority(
  ctx: Context,
  session: AdmittedSession,
  chapterId: Id<"chapters">,
  now: number,
) {
  const chapter = await ctx.db.get(chapterId);
  if (chapter?.status !== "READY" || !admittedVaultScope(session, chapter)) return null;
  const authority = await scopeAuthority(ctx, session, chapter, "replays:view");
  if (!authority) return null;
  const call = await chapterCall(ctx, session, chapter, now);
  if (
    !call ||
    (await hasChapterDeletion(ctx, call, authority.family.ownerUserId)) ||
    !(await privateReplayAllowed(ctx, chapter, now))
  ) {
    return null;
  }
  const replay = await readyPublication(ctx, chapter, call);
  return replay ? { chapter, ...replay, member: authority.member } : null;
}

function grantMatches(
  grant: Grant,
  session: AdmittedSession,
  { chapter, publication, member }: NonNullable<Awaited<ReturnType<typeof replayAuthority>>>,
  now: number,
) {
  return (
    grant.environment === session.environment &&
    grant.deviceId === session.device._id &&
    grant.audience === session.device.platform &&
    grant.adultUserId === session.adult._id &&
    grant.memberId === member._id &&
    grant.memberUpdatedAt === member.updatedAt &&
    grant.chapterId === chapter._id &&
    grant.chapterVersion === chapter.version &&
    grant.publicationId === publication._id &&
    safeInteger(grant.issuedAt) &&
    safeInteger(grant.expiresAt) &&
    grant.issuedAt <= now &&
    grant.expiresAt > now &&
    (session.policy.mode === "local" || grant.expiresAt <= session.policy.expiresAt) &&
    grant.expiresAt - grant.issuedAt <= CHAPTER_PLAYBACK_TTL_MS
  );
}

export async function issueVaultPlaybackGrant(
  ctx: MutationCtx,
  chapterId: Id<"chapters">,
  now: number,
) {
  const session = await admittedVaultSession(ctx, now);
  if (!session) return null;
  const authority = await replayAuthority(ctx, session, chapterId, now);
  if (!authority) return null;
  const rows = await ctx.db
    .query("chapterPlaybackGrants")
    .withIndex("by_device_chapter", (q) =>
      q.eq("deviceId", session.device._id).eq("chapterId", chapterId),
    )
    .take(3);
  if (rows.length > 2) return null;
  const valid = rows.filter((row) => grantMatches(row, session, authority, now));
  const reusable = valid.find((row) => row.expiresAt - now > playbackRenewalWindowMs);
  if (reusable) return { grantId: reusable._id, expiresAt: reusable.expiresAt };
  if (valid.length > 1) return null;
  for (const previous of rows) {
    if (!valid.includes(previous)) await ctx.db.delete(previous._id);
  }
  // Allow a request already carrying the previous grant to finish the handover until it expires.
  const expiresAt = Math.min(
    now + CHAPTER_PLAYBACK_TTL_MS,
    session.policy.mode === "hosted" ? session.policy.expiresAt : Infinity,
  );
  const grantId = await ctx.db.insert("chapterPlaybackGrants", {
    schemaVersion: 1,
    chapterId,
    chapterVersion: authority.chapter.version,
    publicationId: authority.publication._id,
    deviceId: session.device._id,
    adultUserId: session.adult._id,
    memberId: authority.member._id,
    memberUpdatedAt: authority.member.updatedAt,
    environment: session.environment,
    audience: session.device.platform,
    issuedAt: now,
    expiresAt,
  });
  await ctx.scheduler.runAt(expiresAt, expireGrant, { grantId });
  return { grantId, expiresAt };
}

async function authorizedPlayback(
  ctx: MutationCtx,
  request: Pick<ChapterPlaybackRequest, "chapterId" | "grantId">,
  now: number,
) {
  const session = await admittedVaultSession(ctx, now);
  if (!session) return null;
  const chapterId = ctx.db.normalizeId("chapters", request.chapterId);
  const grantId = ctx.db.normalizeId("chapterPlaybackGrants", request.grantId);
  if (!chapterId || !grantId) return null;
  const grant = await ctx.db.get(grantId);
  if (!grant || grant.chapterId !== chapterId || grant.deviceId !== session.device._id) return null;
  const authority = await replayAuthority(ctx, session, chapterId, now);
  return authority && grantMatches(grant, session, authority, now) ? authority : null;
}

export async function readVaultPlaybackObject(
  ctx: MutationCtx,
  request: ChapterPlaybackRequest,
  now: number,
) {
  const authority = await authorizedPlayback(ctx, request, now);
  return authority?.objects[request.resource] ?? null;
}

export async function recordVaultPlayback(
  ctx: MutationCtx,
  request: Pick<ChapterPlaybackRequest, "chapterId" | "grantId">,
  now: number,
) {
  const authority = await authorizedPlayback(ctx, request, now);
  if (!authority) return false;
  // Replay authority also validates the publication's video object. A report never extends a grant.
  const { chapter, publication } = authority;
  if (!safeInteger(publication.createdAt) || now < publication.createdAt) return false;
  if (chapter.firstReplayReportedAt === undefined) {
    await ctx.db.patch(chapter._id, { firstReplayReportedAt: now });
  }
  return true;
}
