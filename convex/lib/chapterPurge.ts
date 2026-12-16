import {
  chapterIllustrationLocalStoreIdSchema,
  chapterIllustrationRequests,
} from "../../packages/validators/src/chapterIllustration";
import {
  chapterPurgeCaptureSchema,
  chapterPurgeCaptureProbeSchema,
  chapterPurgeIllustrationVersionSchema,
  chapterPurgeObjectSchema,
  type ChapterPurgeOutcome,
} from "../../packages/validators/src/chapterPurge";
import { chapterTurnMaxAttempts } from "../../packages/validators/src/chapterTurnProcessing";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { adultLobbyRoomName } from "./adultLobby";
import { chapterProvisionMaxAttempts, persistedBinding } from "./chapterProvision";
import {
  hasNeverAdmittedChapterRoomPrepare,
  hasUnresolvedChapterRoomPrepare,
  roomBindingDigest,
} from "./chapterProvisionAdmission";
import { stoppedSegmentFile } from "./chapterSegments";
import { illustrationKey, localIllustrationStoreId } from "./chapterTurnProcessing";
import { preserveChildModeTerminalEvidence } from "./childModeTermination";
import {
  activeChapterDeletionRequest as activeRequest,
  chapterDeletionSandboxEnvironment as environment,
  processorDeletionHold,
} from "./processorDeletion";
import { canEraseTurnJobs, inventoryTurnProcessors } from "./turnProcessorInventory";
import { noteVaultRemoval } from "./vaultInventory";

type Request = Doc<"chapterDeletionRequests">;
type Progress = Doc<"chapterPurgeProgress">;
type Target = Doc<"chapterPurgeTargets">;
type ObjectTarget = NonNullable<Target["object"]>;
type CaptureTarget = NonNullable<Target["capture"]>;
type CaptureProbe = NonNullable<Target["captureProbe"]>;
type CaptureIdentity = { recordingId: string; segmentId: string; egressId: string; key: string };
type ReadContext = Pick<QueryCtx, "db">;
type WriteContext = Pick<MutationCtx, "db">;
type Fence = { deletionId: Request["_id"]; targetId: Target["_id"]; attempt: number };
type Pointer = { objectKey: string; objectVersion?: string; sha256: string; sizeBytes: number };
type TurnJob = Doc<"chapterTurnJobs">;

const batch = 8;
const leaseMs = 60_000;
const attemptMs = 300_000;
const maxAttempts = 8;
const readyStatuses = ["quarantined", "purging", "partial"] as const;
const reservedIllustration = chapterIllustrationRequests.reserve.shape.image.extend({
  version: chapterIllustrationRequests.confirm.shape.image.shape.version.nullable(),
});
const optionalIllustrationStoreId = chapterIllustrationLocalStoreIdSchema.optional();
const steps = [
  "writes",
  "publications",
  "composition",
  "boundaries",
  "retention",
  "captures",
  "segments",
  "wait",
] as const;

function targetEnvironment(request: Request) {
  return request.environment === "development" ? "dev" : "test";
}

async function digest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function listReadyPurges(ctx: ReadContext, limit = 8) {
  const env = environment();
  if (!env || !Number.isSafeInteger(limit) || limit < 1 || limit > 16) return [];
  const candidates = await Promise.all(
    readyStatuses.map((status) =>
      ctx.db
        .query("chapterDeletionRequests")
        .withIndex("by_environment_status_updated", (q) =>
          q.eq("environment", env).eq("status", status),
        )
        .take(limit),
    ),
  );
  return candidates
    .flat()
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .slice(0, limit)
    .map((request) => request._id);
}

export async function listPurgePage(ctx: ReadContext, cursor: string | null, limit = 8) {
  const env = environment();
  if (!env || !Number.isSafeInteger(limit) || limit < 1 || limit > 16)
    return { deletions: [], cursor: null };
  const page = await ctx.db
    .query("chapterDeletionRequests")
    .withIndex("by_environment_status_updated", (q) =>
      q.eq("environment", env).gte("status", "partial").lte("status", "quarantined"),
    )
    .paginate({ cursor, numItems: limit, maximumRowsRead: limit });
  return {
    deletions: page.page.map((request) => request._id),
    cursor: page.isDone ? null : page.continueCursor,
  };
}

function referenceMatches(pointer: Pointer, target: ObjectTarget) {
  return (
    pointer.sha256 === target.sha256 &&
    pointer.sizeBytes === target.byteLength &&
    pointer.objectVersion !== undefined &&
    (target.versionId === null || pointer.objectVersion === target.versionId)
  );
}

function replayPointers(replay: { video: Pointer; captions: Pointer; thumbnail?: Pointer }) {
  return replay.thumbnail
    ? [replay.video, replay.captions, replay.thumbnail]
    : [replay.video, replay.captions];
}

async function siblingRetains(ctx: ReadContext, chapterId: Request["chapterId"]) {
  const chapter = await ctx.db.get(chapterId);
  return chapter?.status !== "DELETING" && chapter?.status !== "DELETED";
}

async function ownership(ctx: ReadContext, request: Request, object: ObjectTarget) {
  const limit = 17;
  if (object.source === "composition") {
    const [writes, videos, captions, thumbnails] = await Promise.all([
      ctx.db
        .query("chapterCompositionWrites")
        .withIndex("by_object_key", (q) => q.eq("objectKey", object.key))
        .take(limit),
      ctx.db
        .query("chapterReplayPublications")
        .withIndex("by_video_key", (q) => q.eq("video.objectKey", object.key))
        .take(limit),
      ctx.db
        .query("chapterReplayPublications")
        .withIndex("by_captions_key", (q) => q.eq("captions.objectKey", object.key))
        .take(limit),
      ctx.db
        .query("chapterReplayPublications")
        .withIndex("by_thumbnail_key", (q) => q.eq("thumbnail.objectKey", object.key))
        .take(limit),
    ]);
    if ([writes, videos, captions, thumbnails].some((rows) => rows.length === limit))
      return "unknown";
    let ownPinnedPublication = false;
    const publications = new Map(
      [...videos, ...captions, ...thumbnails].map((row) => [row._id, row]),
    );
    for (const row of publications.values()) {
      if (row.environment !== request.environment) continue;
      for (const pointer of replayPointers(row)) {
        if (pointer.objectKey !== object.key) continue;
        const matches = referenceMatches(pointer, object);
        if (row.chapterId === request.chapterId) {
          ownPinnedPublication ||=
            matches &&
            object.versionId !== null &&
            row.callId === request.callId &&
            row.profileId === request.profileId &&
            row.familyId === request.familyId;
        } else {
          if (!matches) return "unknown";
          if (await siblingRetains(ctx, row.chapterId)) return "shared";
        }
      }
    }
    for (const write of writes) {
      if (write.environment !== request.environment || write.chapterId === request.chapterId)
        continue;
      if (!referenceMatches(write, object)) return "unknown";
      if (await siblingRetains(ctx, write.chapterId)) return "shared";
    }
    return ownPinnedPublication ||
      writes.some(
        (write) =>
          write.environment === request.environment &&
          write.chapterId === request.chapterId &&
          write.sha256 === object.sha256 &&
          write.sizeBytes === object.byteLength &&
          (write.objectVersion === undefined ||
            object.versionId === null ||
            write.objectVersion === object.versionId),
      )
      ? "owned"
      : "unknown";
  }
  if (object.source !== "raw") return "unknown";
  const env = targetEnvironment(request);
  const [intents, jobs] = await Promise.all([
    ctx.db
      .query("chapterCaptureIntents")
      .withIndex("by_target", (q) =>
        q.eq("manifest.environment", env).eq("manifest.objectKey", object.key),
      )
      .take(limit),
    ctx.db
      .query("chapterRetentionJobs")
      .withIndex("by_target", (q) =>
        q.eq("binding.environment", env).eq("binding.objectKey", object.key),
      )
      .take(limit),
  ]);
  if (intents.length === limit || jobs.length === limit) return "unknown";
  const references = [
    ...intents.map(({ chapterId, manifest, objectVersion }) => ({
      chapterId,
      objectKey: manifest.objectKey,
      objectVersion,
      ...manifest.expectation,
    })),
    ...jobs.map(({ binding, expectation }) => ({ ...binding, ...expectation })),
  ];
  for (const reference of references) {
    if (reference.chapterId === request.chapterId) continue;
    if (!referenceMatches(reference, object)) return "unknown";
    const siblingId = ctx.db.normalizeId("chapters", reference.chapterId);
    if (!siblingId) return "unknown";
    if (await siblingRetains(ctx, siblingId)) return "shared";
  }
  return references.some(
    (ref) =>
      ref.chapterId === request.chapterId &&
      ref.sha256 === object.sha256 &&
      ref.sizeBytes === object.byteLength &&
      (ref.objectVersion === undefined ||
        object.versionId === null ||
        ref.objectVersion === object.versionId),
  )
    ? "owned"
    : "unknown";
}

async function inventoryObject(
  ctx: WriteContext,
  request: Request,
  source: ObjectTarget["source"],
  pointer: Pointer,
  now: number,
): Promise<Progress["hold"]> {
  const { objectKey: key, objectVersion, sha256, sizeBytes: byteLength } = pointer;
  const facts = chapterPurgeObjectSchema.safeParse({
    kind: "object",
    key,
    versionId: objectVersion ?? null,
    sha256,
    byteLength,
  });
  if (!facts.success) return "object_ownership";
  const object = { source, key, versionId: objectVersion ?? null, sha256, byteLength };
  const identity = await digest(JSON.stringify([request._id, key, objectVersion ?? null]));
  const prior = await targetByIdentity(ctx, request, identity);
  if (prior?.object && (prior.object.sha256 !== sha256 || prior.object.byteLength !== byteLength)) {
    if (prior.state === "open") {
      await ctx.db.patch(prior._id, {
        state: "failed",
        result: "conflict",
        object: undefined,
        settledAt: now,
      });
    }
    return "object_ownership";
  }
  if (prior) return;
  const owner = await ownership(ctx, request, object);
  if (owner === "unknown") return "object_ownership";
  await ctx.db.insert("chapterPurgeTargets", {
    deletionId: request._id,
    identity,
    kind: "object",
    attempt: 0,
    dueAt: now,
    ...(owner === "owned"
      ? { state: "open", object }
      : {
          state: "done",
          result: "shared",
          settledAt: now,
        }),
  });
}

function targetByIdentity(ctx: ReadContext, request: Request, identity: string) {
  return ctx.db
    .query("chapterPurgeTargets")
    .withIndex("by_identity", (q) => q.eq("deletionId", request._id).eq("identity", identity))
    .unique();
}

async function illustrationEvidence(ctx: ReadContext, request: Request, job: TurnJob, now: number) {
  if (
    job.chapterId !== request.chapterId ||
    job.callId !== request.callId ||
    job.environment !== request.environment ||
    job.processingMode !== "synthetic" ||
    (job.status !== "published" && job.status !== "cancelled" && job.status !== "dead_letter") ||
    job.dueAt !== undefined ||
    job.leaseUntil !== undefined ||
    job.leaseToken !== undefined ||
    job.workerId !== undefined ||
    !Number.isSafeInteger(job.attempt) ||
    job.attempt < 1 ||
    job.attempt > chapterTurnMaxAttempts ||
    job.terminalAt === undefined ||
    !Number.isSafeInteger(job.terminalAt) ||
    job.terminalAt < 0 ||
    job.terminalAt > now
  )
    return null;

  const image = reservedIllustration.safeParse(job.illustration);
  const store = optionalIllustrationStoreId.safeParse(job.illustrationLocalStoreId);
  if (!image.success || !store.success) return null;
  const { key, version: versionId, sha256, byteLength, width, height, contentType } = image.data;
  const localStoreId = store.data;
  const facts = { kind: "object" as const, key, versionId, sha256, byteLength };
  if (
    (versionId === null && localStoreId === undefined) ||
    !chapterPurgeObjectSchema.safeParse(facts).success ||
    key !== (await illustrationKey(job))
  )
    return null;
  const turn = await ctx.db.get(job.turnId);
  if (turn?.chapterId !== job.chapterId || turn.callId !== job.callId) return null;
  const matchingTurn =
    job.status === "published"
      ? turn.state.kind === "published"
      : turn.state.kind === "cancelled" ||
        (turn.state.kind === "submitted" && turn.state.jobId === job._id);
  if (!matchingTurn) return null;

  return {
    // Keep one obligation per job. A changed version must never bypass an earlier target.
    identity: await digest(JSON.stringify([request._id, "illustration", job._id])),
    binding: await digest(
      JSON.stringify([
        request._id,
        request.environment,
        request.familyId,
        request.profileId,
        request.chapterId,
        request.callId,
        job._id,
        job.turnId,
        job.attempt,
        job.terminalAt,
        job.status,
        key,
        versionId,
        sha256,
        byteLength,
        width,
        height,
        contentType,
        ...(localStoreId === undefined ? [] : ["local_store", localStoreId]),
      ]),
    ),
    object: { source: "illustration" as const, key, versionId, sha256, byteLength },
    localStoreId,
    terminalAt: job.terminalAt,
  };
}

function illustrationStoreAvailable(localStoreId: string | undefined) {
  return localStoreId === undefined || localStoreId === localIllustrationStoreId();
}

async function illustrationOwner(ctx: ReadContext, key: string) {
  const jobs = await ctx.db
    .query("chapterTurnJobs")
    .withIndex("by_illustration_key", (q) => q.eq("illustration.key", key))
    .take(2);
  return jobs.length === 1 ? jobs[0] : null;
}

async function ownedIllustration(ctx: ReadContext, request: Request, row: Target, now: number) {
  if (
    row.kind !== "illustration" ||
    row.deletionId !== request._id ||
    row.object?.source !== "illustration" ||
    row.capture ||
    row.captureProbe
  )
    return null;
  const job = await illustrationOwner(ctx, row.object.key);
  const evidence = job && (await illustrationEvidence(ctx, request, job, now));
  return evidence !== null &&
    evidence.identity === row.identity &&
    evidence.binding === row.illustrationBinding &&
    evidence.object.key === row.object.key &&
    (evidence.object.versionId === row.object.versionId ||
      (evidence.object.versionId === null &&
        chapterPurgeIllustrationVersionSchema.safeParse(row.object.versionId).success)) &&
    evidence.object.sha256 === row.object.sha256 &&
    evidence.object.byteLength === row.object.byteLength
    ? evidence
    : null;
}

async function activeIllustrationTarget(
  ctx: ReadContext,
  { request, call }: NonNullable<Awaited<ReturnType<typeof activeRequest>>>,
  row: Target,
  now: number,
) {
  if (call.open !== false || (await readProgress(ctx, request))?.step !== "content") return false;
  const evidence = await ownedIllustration(ctx, request, row, now);
  return evidence !== null && illustrationStoreAvailable(evidence.localStoreId);
}

async function reconcileIllustration(
  ctx: WriteContext,
  request: Request,
  job: TurnJob,
  now: number,
) {
  const evidence = await illustrationEvidence(ctx, request, job, now);
  if (
    !evidence ||
    !illustrationStoreAvailable(evidence.localStoreId) ||
    (await illustrationOwner(ctx, evidence.object.key))?._id !== job._id
  )
    return false;
  const { identity, binding, object, terminalAt } = evidence;
  const rows = await ctx.db
    .query("chapterPurgeTargets")
    .withIndex("by_identity", (q) => q.eq("deletionId", request._id).eq("identity", identity))
    .take(2);
  if (rows.length > 1) return false;
  const prior = rows[0];
  if (!prior) {
    await ctx.db.insert("chapterPurgeTargets", {
      deletionId: request._id,
      identity,
      illustrationBinding: binding,
      kind: "illustration",
      state: "open",
      attempt: 0,
      dueAt: now,
      object,
    });
    return false;
  }
  return (
    prior.kind === "illustration" &&
    prior.illustrationBinding === binding &&
    prior.state === "done" &&
    (prior.result === "deleted" || prior.result === "absent") &&
    Number.isSafeInteger(prior.attempt) &&
    prior.attempt > 0 &&
    prior.settledAt !== undefined &&
    Number.isSafeInteger(prior.settledAt) &&
    prior.settledAt >= terminalAt &&
    prior.settledAt <= now &&
    prior.object === undefined &&
    prior.capture === undefined &&
    prior.captureProbe === undefined &&
    prior.authorizedVersion === undefined
  );
}

function captureIdentity(request: Request, locator: CaptureIdentity) {
  return digest(
    JSON.stringify([
      "capture",
      request._id,
      locator.recordingId,
      locator.segmentId,
      locator.egressId,
      locator.key,
    ]),
  );
}

async function captureSettled(ctx: ReadContext, request: Request, locator: CaptureIdentity) {
  const target = await targetByIdentity(ctx, request, await captureIdentity(request, locator));
  return target?.state === "done" && (target.result === "deleted" || target.result === "absent");
}

async function captureOwned(
  ctx: ReadContext,
  request: Request,
  capture: CaptureTarget | CaptureProbe,
  now: number,
) {
  if (
    capture.environment !== targetEnvironment(request) ||
    capture.familyId !== request.familyId ||
    capture.chapterId !== request.chapterId
  )
    return false;
  const [intents, jobs, segment] = await Promise.all([
    ctx.db
      .query("chapterCaptureIntents")
      .withIndex("by_target", (q) =>
        q.eq("manifest.environment", capture.environment).eq("manifest.objectKey", capture.key),
      )
      .take(2),
    ctx.db
      .query("chapterRetentionJobs")
      .withIndex("by_target", (q) =>
        q.eq("binding.environment", capture.environment).eq("binding.objectKey", capture.key),
      )
      .take(17),
    ctx.db.get(capture.segmentId),
  ]);
  const matches = (
    binding: {
      chapterId: string;
      callId: string;
      familyId: string;
      recordingId: string;
      segmentId: string;
      egressId: string;
    },
    expectation: { sha256: string; sizeBytes: number },
  ) =>
    binding.chapterId === request.chapterId &&
    binding.callId === request.callId &&
    binding.familyId === request.familyId &&
    binding.recordingId === capture.recordingId &&
    binding.segmentId === capture.segmentId &&
    binding.egressId === capture.egressId &&
    (capture.sha256 === null || expectation.sha256 === capture.sha256) &&
    expectation.sizeBytes === capture.byteLength;
  if (intents.length > 1 || jobs.length === 17) return false;
  const [intent] = intents;
  if (
    intent &&
    (intent.writeUntil > now ||
      intent.chapterId !== request.chapterId ||
      intent.recordingId !== capture.recordingId ||
      intent.segmentId !== capture.segmentId ||
      !matches(intent.manifest, intent.manifest.expectation))
  )
    return false;
  if (jobs.some(({ binding, expectation }) => !matches(binding, expectation))) return false;
  if (!segment) return intent !== undefined;
  if (segment.recordingId !== capture.recordingId) return false;
  const current = await segmentCapture(ctx, request, segment, now);
  return (
    current?.key === capture.key &&
    current.egressId === capture.egressId &&
    current.byteLength === capture.byteLength
  );
}

async function segmentCapture(
  ctx: ReadContext,
  request: Request,
  segment: Doc<"chapterSegments">,
  now: number,
): Promise<CaptureProbe | null> {
  const recording = await ctx.db.get(segment.recordingId);
  const { chapter } = segment;
  if (
    !recording ||
    recording.callId !== request.callId ||
    recording.chapterId !== request.chapterId ||
    chapter.callId !== request.callId ||
    chapter.chapterId !== request.chapterId ||
    chapter.environment !== request.environment
  )
    return null;
  const file = await stoppedSegmentFile(segment, recording, now);
  return (
    file && {
      ...file,
      kind: "capture_probe",
      environment: targetEnvironment(request),
      chapterId: request.chapterId,
      familyId: request.familyId,
      recordingId: segment.recordingId,
      segmentId: segment._id,
      sha256: null,
    }
  );
}

async function inventoryCapture(
  ctx: WriteContext,
  request: Request,
  probe: CaptureProbe,
  now: number,
): Promise<Progress["hold"]> {
  if (!chapterPurgeCaptureProbeSchema.safeParse(probe).success) return "provider_pending";
  const identity = await captureIdentity(request, probe);
  const previous = await targetByIdentity(ctx, request, identity);
  const prior = previous?.capture ?? previous?.captureProbe;
  if (
    prior &&
    (prior.byteLength !== probe.byteLength ||
      (prior.sha256 !== null && probe.sha256 !== null && prior.sha256 !== probe.sha256))
  )
    return "object_ownership";
  const legacyExhausted =
    previous?.capture &&
    previous.state === "failed" &&
    previous.result === "retryable" &&
    previous.finalityAttempt === undefined;
  if (previous && !legacyExhausted) return;
  const captureProbe = previous?.capture
    ? { ...previous.capture, kind: "capture_probe" as const }
    : probe;
  if (!(await captureOwned(ctx, request, captureProbe, now))) return "provider_pending";
  if (legacyExhausted && previous) {
    await ctx.db.patch(previous._id, {
      state: "awaiting_provider",
      captureProbe,
      dueAt: now,
      result: undefined,
      settledAt: undefined,
    });
    return;
  }
  await ctx.db.insert("chapterPurgeTargets", {
    deletionId: request._id,
    identity,
    kind: "capture",
    attempt: 0,
    dueAt: now,
    state: "awaiting_provider",
    captureProbe,
  });
}

async function readProgress(ctx: ReadContext, request: Request) {
  return ctx.db
    .query("chapterPurgeProgress")
    .withIndex("by_deletion", (q) => q.eq("deletionId", request._id))
    .unique();
}

async function lookupTargets(
  ctx: ReadContext,
  id: Request["_id"],
  state: Target["state"],
  dueBy?: number,
  kind?: Target["kind"],
) {
  if (kind)
    return ctx.db
      .query("chapterPurgeTargets")
      .withIndex("by_kind_state_due", (q) => {
        const scope = q.eq("deletionId", id).eq("kind", kind).eq("state", state);
        return dueBy === undefined ? scope : scope.lte("dueAt", dueBy);
      })
      .first();
  return ctx.db
    .query("chapterPurgeTargets")
    .withIndex("by_state_due", (q) => {
      const scope = q.eq("deletionId", id).eq("state", state);
      return dueBy === undefined ? scope : scope.lte("dueAt", dueBy);
    })
    .first();
}

async function setStatus(
  ctx: WriteContext,
  request: Request,
  status: Request["status"],
  now: number,
) {
  await ctx.db.patch(request._id, { status, version: request.version + 1, updatedAt: now });
  return status;
}

async function inventoryPage(ctx: WriteContext, request: Request, progress: Progress, now: number) {
  const { chapterId, callId, familyId, environment: env } = request;
  const pageSize = progress.step === "composition" || progress.step === "boundaries" ? 1 : batch;
  const pagination = { cursor: progress.cursor, numItems: pageSize, maximumRowsRead: pageSize };
  let hold = progress.hold;
  async function add(source: ObjectTarget["source"], ...pointers: Pointer[]) {
    for (const pointer of pointers) {
      const problem = await inventoryObject(ctx, request, source, pointer, now);
      hold ??= problem;
    }
  }
  async function checkCapture(binding: Omit<CaptureIdentity, "key"> & { objectKey: string }) {
    if (!(await captureSettled(ctx, request, { ...binding, key: binding.objectKey }))) {
      hold ??= "provider_pending";
    }
  }
  const result = await (async () => {
    switch (progress.step) {
      case "writes": {
        const result = await ctx.db
          .query("chapterCompositionWrites")
          .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
          .paginate(pagination);
        for (const row of result.page) {
          if (row.environment === env) await add("composition", row);
          else hold ??= "scope_mismatch";
        }
        return result;
      }
      case "publications": {
        const result = await ctx.db
          .query("chapterReplayPublications")
          .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
          .paginate(pagination);
        for (const row of result.page) {
          if (
            row.environment === env &&
            row.callId === callId &&
            row.familyId === familyId &&
            row.profileId === request.profileId
          ) {
            await add("composition", ...replayPointers(row));
          } else hold ??= "scope_mismatch";
        }
        return result;
      }
      case "composition": {
        const result = await ctx.db
          .query("chapterCompositionOutbox")
          .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
          .paginate(pagination);
        for (const row of result.page) {
          const stage = row.stagingReceipt;
          const final = row.finalObjects;
          await add(
            "composition",
            ...(row.assets ?? []),
            ...(stage ? replayPointers(stage) : []),
            ...(final ? replayPointers(final) : []),
          );
          if (row.status === "RUNNING") hold ??= "write_pending";
        }
        return result;
      }
      case "boundaries": {
        const result = await ctx.db
          .query("chapterReplayBoundaries")
          .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
          .paginate(pagination);
        for (const row of result.page) {
          if (
            row.environment !== env ||
            row.callId !== callId ||
            row.familyId !== familyId ||
            row.profileId !== request.profileId
          ) {
            hold ??= "scope_mismatch";
            continue;
          }
          for (const { binding, evidence } of row.inputs) {
            if (
              binding.chapterId !== chapterId ||
              binding.callId !== callId ||
              binding.familyId !== familyId ||
              binding.environment !== targetEnvironment(request)
            ) {
              hold ??= "scope_mismatch";
              continue;
            }
            await add("raw", { ...binding, ...evidence });
            await checkCapture(binding);
          }
        }
        return result;
      }
      case "retention": {
        const result = await ctx.db
          .query("chapterRetentionJobs")
          .withIndex("by_chapter", (q) => q.eq("binding.chapterId", chapterId))
          .paginate(pagination);
        for (const { binding, expectation, state } of result.page) {
          if (
            binding.callId !== callId ||
            binding.familyId !== familyId ||
            binding.environment !== targetEnvironment(request)
          ) {
            hold ??= "scope_mismatch";
            continue;
          }
          await add("raw", { ...binding, ...expectation });
          await checkCapture(binding);
          if (state.status === "verified") {
            const receipt = state.receipt;
            if (
              receipt.binding.chapterId !== chapterId ||
              receipt.binding.callId !== callId ||
              receipt.binding.familyId !== familyId ||
              receipt.binding.environment !== targetEnvironment(request)
            ) {
              hold ??= "scope_mismatch";
            } else {
              await add("raw", { ...receipt.binding, ...receipt.evidence });
              await checkCapture(receipt.binding);
            }
          }
        }
        return result;
      }
      case "captures": {
        const result = await ctx.db
          .query("chapterCaptureIntents")
          .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
          .paginate(pagination);
        for (const row of result.page) {
          const manifest = row.manifest;
          if (
            manifest.chapterId !== chapterId ||
            manifest.callId !== callId ||
            manifest.familyId !== familyId ||
            manifest.environment !== targetEnvironment(request)
          ) {
            hold ??= "scope_mismatch";
            continue;
          }
          await add("raw", {
            ...manifest,
            ...manifest.expectation,
            objectVersion: row.objectVersion,
          });
          if (row.writeUntil > now) {
            hold ??= "write_pending";
            continue;
          }
          const problem = await inventoryCapture(
            ctx,
            request,
            {
              kind: "capture_probe",
              environment: manifest.environment,
              chapterId,
              familyId,
              recordingId: row.recordingId,
              segmentId: row.segmentId,
              egressId: manifest.egressId,
              key: manifest.objectKey,
              sha256: manifest.expectation.sha256,
              byteLength: manifest.expectation.sizeBytes,
            },
            now,
          );
          hold ??= problem;
        }
        return result;
      }
      case "segments": {
        const result = await ctx.db
          .query("chapterSegments")
          .withIndex("by_chapter", (q) => q.eq("chapter.chapterId", chapterId))
          .paginate(pagination);
        for (const row of result.page) {
          if (row.chapter.callId !== callId || row.chapter.environment !== env) {
            hold ??= "scope_mismatch";
          } else if (row.startDispatched || row.observation) {
            const probe = await segmentCapture(ctx, request, row, now);
            if (!probe) {
              hold ??= "provider_pending";
              continue;
            }
            const problem = await inventoryCapture(ctx, request, probe, now);
            if (!(await captureSettled(ctx, request, probe)))
              hold ??= problem ?? "provider_pending";
          }
        }
        return result;
      }
      case "wait":
      case "content":
        throw new Error("chapter_purge_invalid_inventory_step");
    }
  })();
  const next = result.isDone
    ? steps[steps.indexOf(progress.step as (typeof steps)[number]) + 1]
    : progress.step;
  await ctx.db.patch(progress._id, {
    step: next,
    cursor: result.isDone ? null : result.continueCursor,
    hold,
  });
  return hold;
}
async function eraseChapterContent(ctx: MutationCtx, request: Request, now: number) {
  const { chapterId, callId } = request;
  const turnJobs = await ctx.db
    .query("chapterTurnJobs")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
    .take(batch);
  // Keep the reservation as storage evidence until its exact version has settled.
  let illustrationsSettled = true;
  for (const job of turnJobs) {
    if (
      ("illustration" in job || job.illustrationLocalStoreId !== undefined) &&
      !(await reconcileIllustration(ctx, request, job, now))
    )
      illustrationsSettled = false;
  }
  if (
    !illustrationsSettled ||
    (await lookupTargets(ctx, request._id, "open", undefined, "illustration")) ||
    (await lookupTargets(ctx, request._id, "failed", undefined, "illustration"))
  )
    return "blocked";
  if (!(await canEraseTurnJobs(ctx, request, turnJobs, now))) return "blocked";
  // Read and erase one ordered, bounded group. The final pass reads every index in the
  // same transaction as completion, so any concurrent insert into scope conflicts.
  const groups = [
    () =>
      ctx.db
        .query("chapterPlaybackGrants")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () => turnJobs,
    () =>
      ctx.db
        .query("chapterTurnReceipts")
        .withIndex("by_call_device_request", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterTurnScenes")
        .withIndex("by_chapter_version", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterTurns")
        .withIndex("by_chapter_sequence", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterSetupEvents")
        .withIndex("by_chapter_sequence", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterSetupReceipts")
        .withIndex("by_call_device_request", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterSetupStates")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterBatons")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterBoundaryRounds")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterBoundaryReceipts")
        .withIndex("by_call_device_request", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterRecordingReceipts")
        .withIndex("by_call_device_request", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("recordingCommandReceipts")
        .withIndex("by_call_actor_request", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterPresence")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterPresenceEvents")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("recordingAcceptances")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("recordingHandoffs")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterMedia")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterProvisionIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterShutdownIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("handoffClosureIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("callShutdownIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("callNotificationIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("callCreateReceipts")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("callCommandReceipts")
        .withIndex("by_call_device_request", (q) => q.eq("callId", callId))
        .take(batch),
    () =>
      ctx.db
        .query("adultLobbyExitReceipts")
        .withIndex("by_call_actor_request", (q) => q.eq("callId", callId))
        .take(batch),
    async () => {
      const publications = await ctx.db
        .query("chapterReplayPublications")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch);
      // The inventory helper verifies the persisted batch before the loop deletes it.
      if (publications.length > 0) await noteVaultRemoval(ctx, publications, now);
      return publications;
    },
    () =>
      ctx.db
        .query("chapterCompositionWrites")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterCompositionOutbox")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterReplayBoundaries")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterRetentionJobs")
        .withIndex("by_chapter", (q) => q.eq("binding.chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterCaptureIntents")
        .withIndex("by_chapter", (q) => q.eq("chapterId", chapterId))
        .take(batch),
    () =>
      ctx.db
        .query("chapterSegments")
        .withIndex("by_chapter", (q) => q.eq("chapter.chapterId", chapterId))
        .take(batch),
  ];
  for (const read of groups) {
    const rows = await read();
    if (rows.length === 0) continue;
    for (const row of rows) await ctx.db.delete(row._id);
    return "pending";
  }

  const recording = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .first();
  if (recording) {
    const events = await ctx.db
      .query("chapterSegmentEvents")
      .withIndex("by_track_kind", (q) => q.eq("recordingId", recording._id))
      .take(batch);
    if (events.length) {
      for (const event of events) await ctx.db.delete(event._id);
    } else {
      await ctx.db.delete(recording._id);
    }
    return "pending";
  }
  return "done";
}

type Provision = Doc<"chapterProvisionIntents">;
type Prepared = Doc<"chapterMedia">;
type Closure = Doc<"handoffClosureIntents">;
type Call = Doc<"callSessions">;

function confirmedTime(at: number | undefined, from: number, now: number) {
  return at !== undefined && Number.isSafeInteger(at) && at >= from && at <= now;
}

function matchesPreparedRoom(
  media: Prepared,
  binding: NonNullable<Provision["prepareAdmission"]>["binding"],
) {
  return (
    media.chapterRoomName === binding.chapterRoomName &&
    media.remoteParticipantId === binding.remoteParticipantId &&
    media.childParticipantId === binding.childParticipantId &&
    media.supervisorIdentity === binding.supervisorParticipantId
  );
}

async function preCaptureProvisionClosed(
  intent: Provision,
  media: Prepared | undefined,
  now: number,
) {
  if (
    intent.status !== "DEAD_LETTER" ||
    intent.fenceReason === undefined ||
    hasUnresolvedChapterRoomPrepare(intent) ||
    intent.completedAt !== undefined ||
    intent.leaseExpiresAt !== undefined ||
    intent.heartbeatAt !== undefined ||
    intent.cleanupDueAt !== undefined ||
    (intent.cleanup !== undefined && intent.cleanup.status !== "RECONCILED")
  ) {
    return false;
  }

  // Rotation writes a retirement marker only after an atomic never-admitted fence or an exact
  // discard. Every settled create must still have its current binding or a discarded generation.
  const retired = intent.retiredRoomGenerations ?? [];
  const settled = intent.settledPrepareReceipts ?? [];
  const retiredByGeneration = new Map(retired.map((entry) => [entry.roomGeneration, entry.reason]));
  const settledByGeneration = new Map(settled.map((entry) => [entry.roomGeneration, entry]));
  const generation = intent.roomGeneration;
  const current = generation === undefined ? undefined : settledByGeneration.get(generation);
  const prefix = `${intent._id}-`;
  const generationAttempt = generation === undefined ? 0 : Number(generation.slice(prefix.length));
  if (
    retired.length > chapterProvisionMaxAttempts ||
    settled.length > chapterProvisionMaxAttempts ||
    retiredByGeneration.size !== retired.length ||
    settledByGeneration.size !== settled.length ||
    (generation === undefined
      ? retired.length !== 0 || settled.length !== 0
      : retired[0]?.roomGeneration !== "legacy" ||
        !Number.isSafeInteger(generationAttempt) ||
        generationAttempt < 1 ||
        generationAttempt > intent.attempt ||
        generation !== `${prefix}${generationAttempt}` ||
        retiredByGeneration.has(generation)) ||
    retired.slice(1).some(({ roomGeneration, reason }) => {
      const attempt = Number(roomGeneration.slice(prefix.length));
      return (
        !Number.isSafeInteger(attempt) ||
        attempt < 1 ||
        attempt >= generationAttempt ||
        roomGeneration !== `${prefix}${attempt}` ||
        (reason === "DISCARDED") !== settledByGeneration.has(roomGeneration)
      );
    }) ||
    settled.some(
      (receipt) =>
        receipt.roomGeneration !== `${prefix}${receipt.attempt}` ||
        (receipt.roomGeneration !== generation &&
          retiredByGeneration.get(receipt.roomGeneration) !== "DISCARDED"),
    )
  ) {
    return false;
  }
  if (
    media &&
    (media.callId !== intent.callId ||
      media.chapterId !== intent.chapterId ||
      media.environment !== intent.environment ||
      media.closureIntentId !== intent.closureIntentId ||
      media.handoffId !== intent.handoffId ||
      media.callVersion !== intent.callVersion ||
      media.authorityRevision !== intent.handoffRevision ||
      media.supervisorIdentity !== intent.supervisorIdentity ||
      (media.roomGeneration !== generation &&
        !retiredByGeneration.has(media.roomGeneration ?? "legacy")))
  ) {
    return false;
  }

  const admission = intent.prepareAdmission;
  if (intent.operation === "prepare") {
    return (
      hasNeverAdmittedChapterRoomPrepare(intent) &&
      generationAttempt === intent.attempt &&
      current === undefined &&
      intent.reconciledAt === undefined &&
      intent.cleanup === undefined &&
      intent.chapterRoomName === undefined &&
      (admission
        ? admission.state === "FENCED" &&
          generationAttempt === admission.attempt &&
          admission.binding.callId === intent.callId &&
          admission.binding.chapterId === intent.chapterId &&
          admission.binding.environment === intent.environment &&
          admission.binding.authorityRevision === intent.handoffRevision &&
          !!media &&
          media.roomGeneration === generation &&
          matchesPreparedRoom(media, admission.binding)
        : !media || media.roomGeneration !== generation)
    );
  }
  if (
    intent.operation !== "discard" ||
    admission !== undefined ||
    !confirmedTime(intent.reconciledAt, intent.createdAt, now)
  ) {
    return false;
  }
  const binding = persistedBinding(intent);
  return (
    binding !== null &&
    (!media || (media.roomGeneration === generation && matchesPreparedRoom(media, binding))) &&
    (generation === undefined ||
      (current?.roomSid === binding.roomSid &&
        current.bindingDigest === (await roomBindingDigest(binding))))
  );
}

async function preCaptureProviderClosed(
  ctx: ReadContext,
  call: Call,
  closure: Closure,
  provision: Provision,
  media: Prepared | undefined,
  lobbyShutdown: Doc<"callShutdownIntents">[],
  now: number,
) {
  const [handoffs, segment, capture] = await Promise.all([
    ctx.db
      .query("recordingHandoffs")
      .withIndex("by_call", (q) => q.eq("callId", call._id))
      .take(2),
    ctx.db
      .query("chapterSegments")
      .withIndex("by_chapter", (q) => q.eq("chapter.chapterId", call.chapterId))
      .first(),
    ctx.db
      .query("chapterCaptureIntents")
      .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
      .first(),
  ]);
  const handoff = handoffs[0];
  return (
    (call.status === "CANCELLED" || call.status === "FAILED" || call.status === "ENDED") &&
    handoffs.length === 1 &&
    !segment &&
    !capture &&
    handoff.status === "COMMITTED" &&
    handoff.callerConfirmed &&
    handoff.chapterId === call.chapterId &&
    handoff.familyId === call.familyId &&
    handoff.profileId === call.profileId &&
    handoff.remoteAdultId === call.callerAdultId &&
    handoff.nearbyAdultId === call.recipientAdultId &&
    handoff.supervisorDeviceId === call.recipientDeviceId &&
    handoff.consentGrantId === call.consentGrantId &&
    handoff.consentGrantVersion === call.consentGrantVersion &&
    closure.status === "COMPLETED" &&
    closure.chapterId === call.chapterId &&
    closure.handoffId === handoff._id &&
    closure.createdAt === handoff.committedAt &&
    confirmedTime(closure.roomAbsentConfirmedAt, closure.createdAt, now) &&
    closure.attempt > 0 &&
    closure.leaseExpiresAt === undefined &&
    closure.heartbeatAt === undefined &&
    closure.originatingRevision === handoff.authorityRevision &&
    closure.authorityRevision === closure.originatingRevision + 1 &&
    closure.authorityRevision < call.authorityRevision &&
    closure.callVersion < call.version &&
    closure.roomName ===
      adultLobbyRoomName({ ...call, authorityRevision: handoff.authorityRevision }) &&
    /^[A-Za-z0-9_-]{1,256}$/.test(closure.roomSid) &&
    closure.supervisorIdentity ===
      `nearby-${handoff.nearbyAdultId}-${handoff.supervisorDeviceId}` &&
    // Stop can queue another removal for the already-closed lobby. Its exact room and SID
    // must be covered by the completed closure, or the independent shutdown must complete.
    lobbyShutdown.every(
      (row) =>
        row.chapterId === call.chapterId &&
        !row.stopRecording &&
        (row.status === "COMPLETED" ||
          (row.lobbyRoom?.roomName === closure.roomName &&
            row.lobbyRoom.roomSid === closure.roomSid)),
    ) &&
    provision.chapterId === call.chapterId &&
    provision.environment === call.environment &&
    provision.closureIntentId === closure._id &&
    provision.handoffId === handoff._id &&
    provision.callVersion === closure.callVersion &&
    provision.authorityRevision === closure.authorityRevision &&
    provision.handoffRevision === closure.originatingRevision &&
    provision.supervisorIdentity === closure.supervisorIdentity &&
    provision.consentGrantVersion === handoff.consentGrantVersion &&
    (!media ||
      (media.familyId === call.familyId &&
        media.profileId === call.profileId &&
        media.consentGrantId === handoff.consentGrantId &&
        media.consentGrantVersion === handoff.consentGrantVersion &&
        media.lobbyRoomName === closure.roomName &&
        media.lobbyRoomSid === closure.roomSid)) &&
    (await preCaptureProvisionClosed(provision, media, now))
  );
}

async function providerClosed(ctx: ReadContext, request: Request, call: Call, now: number) {
  const { callId, chapterId, environment: env } = request;
  const [recordings, chapterShutdown, lobbyShutdown, handoffs, provisions, media] =
    await Promise.all([
      ctx.db
        .query("chapterRecordings")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(17),
      ctx.db
        .query("chapterShutdownIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(17),
      ctx.db
        .query("callShutdownIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(17),
      ctx.db
        .query("handoffClosureIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(17),
      ctx.db
        .query("chapterProvisionIntents")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(17),
      ctx.db
        .query("chapterMedia")
        .withIndex("by_call", (q) => q.eq("callId", callId))
        .take(17),
    ]);
  if (
    [recordings, chapterShutdown, lobbyShutdown, handoffs, provisions, media].some(
      (rows) => rows.length >= 17,
    )
  ) {
    return false;
  }
  if (recordings.length === 0 && chapterShutdown.length === 0) {
    if (handoffs.length === 0) {
      const [handoff, lock] = await Promise.all([
        ctx.db
          .query("recordingHandoffs")
          .withIndex("by_call", (q) => q.eq("callId", callId))
          .first(),
        ctx.db
          .query("childModeLocks")
          .withIndex("by_call", (q) => q.eq("callId", callId))
          .first(),
      ]);
      if (handoff || lock) return false;
    } else {
      // Completed lobby closure and provisioning are written atomically. A missing provision
      // therefore cannot prove a closed pre-capture room.
      return (
        handoffs.length === 1 &&
        provisions.length === 1 &&
        media.length <= 1 &&
        (await preCaptureProviderClosed(
          ctx,
          call,
          handoffs[0],
          provisions[0],
          media[0],
          lobbyShutdown,
          now,
        ))
      );
    }
  }
  return (
    recordings.every(
      (row) =>
        row.chapterId === chapterId &&
        row.binding.chapterId === chapterId &&
        row.binding.callId === callId &&
        row.binding.environment === env &&
        row.phase === "stopped" &&
        row.revocation?.status === "confirmed" &&
        chapterShutdown.some(
          (intent) =>
            intent.chapterRoomName === row.binding.chapterRoomName &&
            intent.roomSid === row.binding.roomSid &&
            media.every(
              (binding) =>
                binding.chapterRoomName !== intent.chapterRoomName ||
                binding.handoffId === intent.handoffId,
            ),
        ),
    ) &&
    chapterShutdown.every(
      (row) =>
        row.chapterId === chapterId &&
        row.environment === env &&
        row.status === "COMPLETED" &&
        row.roomAbsentConfirmedAt !== undefined,
    ) &&
    lobbyShutdown.every((row) => row.chapterId === chapterId && row.status === "COMPLETED") &&
    handoffs.every((row) => row.chapterId === chapterId && row.status === "COMPLETED") &&
    media.every(
      (row) =>
        row.chapterId === chapterId &&
        row.environment === env &&
        chapterShutdown.some(
          (intent) =>
            intent.chapterRoomName === row.chapterRoomName && intent.handoffId === row.handoffId,
        ),
    ) &&
    provisions.every(
      (row) =>
        row.chapterId === chapterId &&
        row.environment === env &&
        row.status === "COMPLETED" &&
        (row.cleanup?.status === "RECONCILED" ||
          (row.roomSid !== undefined &&
            chapterShutdown.some(
              (intent) => intent.provisionIntentId === row._id && intent.roomSid === row.roomSid,
            ))),
    )
  );
}

export async function reconcilePurge(ctx: MutationCtx, id: Request["_id"], now = Date.now()) {
  const active = await activeRequest(ctx, id);
  if (!active) {
    const request = environment() && (await ctx.db.get(id));
    return request && request.environment === environment() && request.status === "completed"
      ? "completed"
      : null;
  }
  const { request, chapter, call } = active;
  const progress = await readProgress(ctx, request);
  if (!progress) {
    await ctx.db.insert("chapterPurgeProgress", { deletionId: id, step: "writes", cursor: null });
    return setStatus(ctx, request, "purging", now);
  }
  if (progress.step !== "wait" && progress.step !== "content") {
    const hold = await inventoryPage(ctx, request, progress, now);
    return setStatus(
      ctx,
      request,
      hold || request.status === "partial" ? "partial" : "purging",
      now,
    );
  }
  if (progress.step === "wait") {
    const turnInventory = await inventoryTurnProcessors(ctx, request, progress, batch, now);
    if (!turnInventory.finished)
      return setStatus(
        ctx,
        request,
        turnInventory.held || progress.hold || request.status === "partial" ? "partial" : "purging",
        now,
      );
    const [pending, failed, awaitingProvider, processorHold] = await Promise.all([
      lookupTargets(ctx, id, "open"),
      lookupTargets(ctx, id, "failed"),
      lookupTargets(ctx, id, "awaiting_provider"),
      processorDeletionHold(ctx, id),
    ]);
    if (pending)
      return setStatus(
        ctx,
        request,
        turnInventory.held ||
          progress.hold ||
          failed ||
          pending.kind === "capture" ||
          processorHold === "dead_letter"
          ? "partial"
          : "purging",
        now,
      );
    if (
      progress.hold ||
      failed ||
      awaitingProvider ||
      call.open ||
      !(await providerClosed(ctx, request, call, now))
    ) {
      // Inventory again after a bounded pass so late trusted evidence can resolve a hold.
      await ctx.db.patch(progress._id, { step: "writes", cursor: null, hold: undefined });
      return setStatus(ctx, request, "partial", now);
    }
    if (turnInventory.held) return setStatus(ctx, request, "partial", now);
    if (processorHold)
      return setStatus(ctx, request, processorHold === "dead_letter" ? "partial" : "purging", now);
    // Check terminal evidence while all room and recording history still exists.
    await preserveChildModeTerminalEvidence(ctx, call._id, now);
    await ctx.db.patch(progress._id, { step: "content" });
    return setStatus(ctx, request, "purging", now);
  }
  if (call.open) return setStatus(ctx, request, "partial", now);
  const processorHold = await processorDeletionHold(ctx, id);
  if (processorHold)
    return setStatus(ctx, request, processorHold === "dead_letter" ? "partial" : "purging", now);
  // Chapter deletion takes precedence over prompt and provider receipt retention. Read again in
  // the completion transaction so an in-scope residual cannot race the final status update.
  const prompts = await ctx.db
    .query("jobs")
    .withIndex("by_kind_notification_call", (q) =>
      q.eq("kind", "CALL_NOTIFICATION").eq("payload.callId", request.callId),
    )
    .take(batch);
  if (
    prompts.some(
      (job) =>
        job.kind !== "CALL_NOTIFICATION" ||
        job.payload.callId !== request.callId ||
        job.environment !== request.environment,
    )
  )
    return setStatus(ctx, request, "partial", now);
  if (prompts.length > 0) {
    for (const job of prompts) await ctx.db.delete(job._id);
    return setStatus(ctx, request, "purging", now);
  }
  const receipts = await ctx.db
    .query("callNotificationReceipts")
    .withIndex("by_call", (q) => q.eq("callId", request.callId))
    .take(batch);
  if (
    receipts.some(
      (receipt) =>
        receipt.chapterId !== request.chapterId || receipt.environment !== request.environment,
    )
  )
    return setStatus(ctx, request, "partial", now);
  if (receipts.length > 0) {
    for (const receipt of receipts) await ctx.db.delete(receipt._id);
    return setStatus(ctx, request, "purging", now);
  }
  const transfers = await ctx.db
    .query("replayUsageTransfers")
    .withIndex("by_chapter", (q) => q.eq("chapterId", request.chapterId))
    .take(batch);
  if (
    transfers.some(
      (transfer) =>
        transfer.familyId !== request.familyId || transfer.environment !== request.environment,
    )
  )
    return setStatus(ctx, request, "partial", now);
  if (transfers.length > 0) {
    for (const transfer of transfers) await ctx.db.delete(transfer._id);
    return setStatus(ctx, request, "purging", now);
  }
  const erased = await eraseChapterContent(ctx, request, now);
  if (erased !== "done")
    return setStatus(ctx, request, erased === "blocked" ? "partial" : "purging", now);
  await ctx.db.delete(call._id);
  await ctx.db.patch(chapter._id, {
    status: "DELETED",
    version: chapter.version + 1,
    updatedAt: now,
    firstReplayReportedAt: undefined,
    deliveryUsage: undefined,
  });
  await ctx.db.delete(progress._id);
  await ctx.db.insert("auditLogs", {
    action: "chapter.deletion.completed",
    targetType: "chapter",
    targetId: request.chapterId,
    actorUserId: request.requestedByUserId,
    createdAt: now,
  });
  return setStatus(ctx, request, "completed", now);
}

export async function claimPurge(
  ctx: WriteContext,
  id: Request["_id"],
  captureEnabled = false,
  now = Date.now(),
) {
  const active = await activeRequest(ctx, id);
  if (!active) return null;
  const { request } = active;
  const step = (await readProgress(ctx, request))?.step;
  const illustrations = step === "content" && active.call.open === false;
  if (!illustrations && step !== "wait") return null;
  const kind = illustrations ? "illustration" : captureEnabled ? undefined : "object";
  const open = await lookupTargets(ctx, id, "open", now, kind);
  const row =
    open ??
    (!illustrations && captureEnabled
      ? await lookupTargets(ctx, id, "awaiting_provider", now)
      : null);
  if (!row) return null;
  const { object, capture, captureProbe } = row;
  const illustration =
    row.kind === "illustration" && illustrations
      ? await ownedIllustration(ctx, request, row, now)
      : null;
  if (illustration && !illustrationStoreAvailable(illustration.localStoreId)) return null;
  const localStoreId = illustration?.localStoreId;
  const probe = row.state === "awaiting_provider" ? captureProbe : undefined;
  const target =
    probe ??
    capture ??
    (object && {
      kind: "object" as const,
      key: object.key,
      versionId: object.versionId,
      sha256: object.sha256,
      byteLength: object.byteLength,
      ...(localStoreId === undefined ? {} : { localStoreId }),
    });
  if (!target) return null;
  const exact = probe ?? capture;
  const owned =
    row.kind === "illustration"
      ? illustration
        ? "owned"
        : "unknown"
      : exact
        ? (await captureOwned(ctx, request, exact, now))
          ? "owned"
          : "unknown"
        : object && (await ownership(ctx, request, object));
  if (probe && owned !== "owned") {
    await ctx.db.patch(row._id, { dueAt: now + leaseMs });
    return null;
  }
  if (owned !== "owned" || (!probe && attemptsSinceFinality(row) >= maxAttempts)) {
    await ctx.db.patch(row._id, {
      state: owned === "shared" ? "done" : "failed",
      result: owned === "shared" ? "shared" : owned === "unknown" ? "conflict" : "retryable",
      object: owned === "shared" ? undefined : row.object,
      authorizedVersion: undefined,
      absoluteExpiry: undefined,
      heartbeatAt: undefined,
      settledAt: now,
    });
    return null;
  }
  const attempt = row.attempt + 1;
  await ctx.db.patch(row._id, {
    attempt,
    dueAt: now + leaseMs,
    heartbeatAt: now,
    absoluteExpiry: now + attemptMs,
    authorizedVersion: undefined,
    settledAt: undefined,
    result: undefined,
  });
  return {
    fence: { deletionId: id, targetId: row._id, attempt },
    target,
  };
}

async function fencedTarget(ctx: ReadContext, fence: Fence) {
  if (!Number.isSafeInteger(fence.attempt) || fence.attempt < 1) return null;
  const target = await ctx.db.get(fence.targetId);
  return target?.deletionId === fence.deletionId && target.attempt === fence.attempt
    ? target
    : null;
}

function alive(target: Target, now: number) {
  return (
    (target.state === "open" || target.state === "awaiting_provider") &&
    target.absoluteExpiry !== undefined &&
    target.absoluteExpiry > now &&
    target.dueAt > now
  );
}

function attemptsSinceFinality(target: Target) {
  return target.attempt - (target.finalityAttempt ?? 0);
}

export async function heartbeatPurge(ctx: WriteContext, fence: Fence, now = Date.now()) {
  const active = await activeRequest(ctx, fence.deletionId);
  if (!active) return false;
  const row = await fencedTarget(ctx, fence);
  if (
    !row ||
    !alive(row, now) ||
    row.absoluteExpiry === undefined ||
    (row.kind === "illustration" && !(await activeIllustrationTarget(ctx, active, row, now)))
  )
    return false;
  await ctx.db.patch(row._id, {
    heartbeatAt: now,
    dueAt: Math.min(now + leaseMs, row.absoluteExpiry),
  });
  return true;
}

export async function authorizePurge(
  ctx: WriteContext,
  fence: Fence,
  versionId: string | null,
  now = Date.now(),
) {
  const active = await activeRequest(ctx, fence.deletionId);
  const row = active && (await fencedTarget(ctx, fence));
  if (
    !active ||
    !row ||
    row.state !== "open" ||
    !alive(row, now) ||
    (row.authorizedVersion !== undefined && row.authorizedVersion !== versionId)
  )
    return false;
  if (row.kind === "illustration") {
    const object = row.object;
    if (
      !object ||
      (object.versionId !== null && object.versionId !== versionId) ||
      !chapterPurgeObjectSchema.safeParse({
        kind: "object",
        key: object.key,
        versionId,
        sha256: object.sha256,
        byteLength: object.byteLength,
      }).success ||
      !(await activeIllustrationTarget(ctx, active, row, now))
    )
      return false;
    // Persist the discovered version before storage can unlink it. Retries use this same pin.
    await ctx.db.patch(row._id, { authorizedVersion: versionId, object: { ...object, versionId } });
    return true;
  }
  if (row.capture) {
    if (versionId !== null || !(await captureOwned(ctx, active.request, row.capture, now)))
      return false;
    await ctx.db.patch(row._id, { authorizedVersion: null });
    return true;
  }
  if (!row.object) return false;
  const { key, sha256, byteLength } = row.object;
  if (
    !chapterPurgeObjectSchema.safeParse({ kind: "object", key, sha256, byteLength, versionId })
      .success ||
    (row.object.versionId !== null && row.object.versionId !== versionId) ||
    (await ownership(ctx, active.request, { ...row.object, versionId })) !== "owned"
  )
    return false;
  // Pin the actual version from an installation that did not reach its original receipt.
  await ctx.db.patch(row._id, {
    authorizedVersion: versionId,
    object: { ...row.object, versionId },
  });
  return true;
}

export async function commitPurge(
  ctx: WriteContext,
  fence: Fence,
  outcome: ChapterPurgeOutcome,
  now = Date.now(),
  sha256?: string,
) {
  const env = environment();
  const request = env && (await ctx.db.get(fence.deletionId));
  if (!request || request.environment !== env) return "stale";
  const row = await fencedTarget(ctx, fence);
  if (!row) return "stale";
  const final = outcome === "provider_final";
  if (final !== (sha256 !== undefined)) return "stale";
  if (row.settledAt !== undefined) {
    return row.result === outcome && (!final || row.capture?.sha256 === sha256)
      ? "duplicate"
      : "stale";
  }
  if (row.state === "awaiting_provider")
    return row.kind === "capture" ? commitProbe(ctx, request, row, outcome, sha256, now) : "stale";
  if (final || outcome === "provider_pending" || (!row.object && !row.capture) || !alive(row, now))
    return "stale";
  const active = await activeRequest(ctx, fence.deletionId);
  if (!active) return "stale";
  if (
    row.kind === "illustration" &&
    (!(await activeIllustrationTarget(ctx, active, row, now)) ||
      ((outcome === "deleted" || outcome === "absent") &&
        row.authorizedVersion !== row.object?.versionId))
  )
    return "stale";
  if (
    (outcome === "deleted" &&
      (row.capture ? row.authorizedVersion !== null : typeof row.authorizedVersion !== "string")) ||
    (outcome === "absent" && row.authorizedVersion === undefined)
  )
    return "stale";

  const attempts = attemptsSinceFinality(row);
  const retry = outcome === "retryable" && attempts < maxAttempts;
  const success = outcome === "deleted" || outcome === "absent";
  await ctx.db.patch(row._id, {
    result: outcome,
    settledAt: now,
    state: success ? "done" : retry ? "open" : "failed",
    dueAt: retry ? now + 1000 * 2 ** attempts : now,
    object: success ? undefined : row.object,
    capture: success ? undefined : row.capture,
    absoluteExpiry: undefined,
    heartbeatAt: undefined,
    authorizedVersion: undefined,
  });
  return "committed";
}

async function commitProbe(
  ctx: WriteContext,
  request: Request,
  row: Target,
  outcome: ChapterPurgeOutcome,
  sha256: string | undefined,
  now: number,
) {
  const probe = row.captureProbe;
  if (
    !probe ||
    !alive(row, now) ||
    (outcome !== "provider_pending" && outcome !== "provider_final") ||
    !(await activeRequest(ctx, request._id))
  )
    return "stale";
  const lease = {
    result: outcome,
    settledAt: now,
    absoluteExpiry: undefined,
    heartbeatAt: undefined,
  };
  if (outcome === "provider_pending") {
    const probeBackoff = Math.min((row.probeBackoff ?? 0) + 1, 6);
    await ctx.db.patch(row._id, { ...lease, probeBackoff, dueAt: now + 1000 * 2 ** probeBackoff });
    return "committed";
  }
  const capture = { ...probe, kind: "capture" as const, sha256: sha256 ?? "" };
  if (
    row.finalityAttempt !== undefined ||
    (probe.sha256 !== null && probe.sha256 !== sha256) ||
    !chapterPurgeCaptureSchema.safeParse(capture).success ||
    !(await captureOwned(ctx, request, capture, now))
  )
    return "stale";
  await ctx.db.patch(row._id, {
    ...lease,
    state: "open",
    capture,
    captureProbe: undefined,
    probeBackoff: undefined,
    finalityAttempt: row.attempt,
    dueAt: now,
  });
  return "committed";
}
