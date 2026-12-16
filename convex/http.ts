import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { httpAction, type ActionCtx } from "./_generated/server";
import { httpRouter, makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { clerkIdentitySyncEventSchema, isStrongServiceSecret } from "@storytime/validators";
import { z } from "zod";
import { chapterCompositionCommandSchema } from "../packages/validators/src/chapterComposition";
import { chapterRetentionRequests } from "../packages/validators/src/chapterCapture";
import { chapterIllustrationRequests } from "../packages/validators/src/chapterIllustration";
import { chapterPurgeCommandSchemas } from "../packages/validators/src/chapterPurge";
import { chapterPlaybackRequestSchema } from "../packages/validators/src/chapterVault";
import {
  replayUsageCommandSchema,
  type ReplayUsageCommand,
} from "../packages/validators/src/deliveryUsage";
import {
  chapterRoomAdmissionRequestSchema,
  chapterRoomSettlementRequestSchema,
} from "../packages/validators/src/chapterRoomAdmission";
import {
  chapterTurnProcessingRequests,
  chapterTurnProcessingResponses,
  syntheticChapterTurnEnvironment,
} from "../packages/validators/src/chapterTurnProcessing";
import {
  processorDeletionResultSchema,
  processorDeletionTaskSchema,
} from "../packages/validators/src/processorDeletion";
import { callNotificationRequests } from "./lib/callNotificationHttp";
import { callReceiptRequests } from "./lib/callReceiptHttp";
import { validEgressRuntime } from "./lib/chapterSegmentTables";

const http = httpRouter();
const secretCheckPayload = new TextEncoder().encode("storytime-clerk-sync-v1");

async function secretsMatch(expected: string, supplied: string): Promise<boolean> {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const [expectedKey, suppliedKey] = await Promise.all([
    crypto.subtle.importKey("raw", new TextEncoder().encode(expected), algorithm, false, [
      "verify",
    ]),
    crypto.subtle.importKey("raw", new TextEncoder().encode(supplied), algorithm, false, ["sign"]),
  ]);
  const suppliedSignature = await crypto.subtle.sign(algorithm, suppliedKey, secretCheckPayload);
  return crypto.subtle.verify(algorithm, expectedKey, suppliedSignature, secretCheckPayload);
}

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const presenceSchema = z
  .object({
    roomName: opaqueId,
    roomSid: opaqueId,
    identity: opaqueId,
    connectionId: opaqueId,
    eventId: opaqueId,
    kind: z.enum(["joined", "left"]),
    occurredAt: z.number().int().nonnegative().multipleOf(1000),
  })
  .strict();
const chapterPresenceSchema = presenceSchema.extend({
  roomName: z.string().regex(/^st-chapter-(?:development|test)-[0-9a-f]{40}$/),
  identity: z.string().regex(/^chapter-(?:remote|child)-[0-9a-f]{40}$/),
});
const chapterSegmentBase = {
  eventId: opaqueId,
  occurredAt: z.number().int().nonnegative().multipleOf(1000),
  roomName: z.string().regex(/^st-chapter-(?:development|test)-[0-9a-f]{40}$/),
  roomSid: opaqueId,
  trackSid: opaqueId,
};
const chapterSegmentSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        ...chapterSegmentBase,
        kind: z.enum(["published", "unpublished"]),
        identity: z.string().regex(/^chapter-(?:remote|child)-[0-9a-f]{40}$/),
        participantSid: opaqueId,
        source: z.enum(["camera", "microphone"]),
      })
      .strict(),
    z
      .object({
        ...chapterSegmentBase,
        kind: z.literal("egress"),
        egressId: opaqueId,
        phase: z.enum(["requested", "active", "stopping", "stopped", "failed"]),
        providerStartedAtNs: z.string().optional(),
        providerEndedAtNs: z.string().optional(),
      })
      .strict(),
  ])
  .refine((event) => event.kind !== "egress" || validEgressRuntime(event));
const maxPresenceBytes = 2048;
const maxSegmentEventBytes = 2048;
const maxEventAgeMs = 5 * 60 * 1000;
const lobbyBeginSchema = z
  .object({
    callId: opaqueId,
    expectedCallVersion: z.number().int().positive().safe(),
    expectedAuthorityRevision: z.number().int().positive().safe(),
    roomSid: opaqueId,
  })
  .strict();
const maxLobbyBeginBytes = 1024;

function boundaryError(status: number, error: string) {
  return Response.json({ ok: false, error }, { status, headers: { "cache-control": "no-store" } });
}

/**
 * The web server is the only caller of the provider-evidence endpoints. They share the
 * ingress credential so a supplied secret never reaches a mutation before timing-safe comparison.
 */
async function hasLobbyIngressSecret(request: Request): Promise<boolean> {
  const expectedSecret = process.env.LIVEKIT_LOBBY_INGRESS_SECRET;
  const authorization = request.headers.get("authorization");
  const suppliedSecret = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  return (
    isStrongServiceSecret(expectedSecret) &&
    isStrongServiceSecret(suppliedSecret) &&
    suppliedSecret.length === expectedSecret.length &&
    (await secretsMatch(expectedSecret, suppliedSecret))
  );
}

async function readBoundedIngressBody(request: Request, maxBytes: number): Promise<string | null> {
  if (Number(request.headers.get("content-length")) > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return body + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

http.route({
  path: "/internal/clerk-sync",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const expectedSecret = process.env.CLERK_SYNC_SECRET;
    const authorization = request.headers.get("authorization");
    const suppliedSecret = authorization?.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : "";
    if (
      !isStrongServiceSecret(expectedSecret) ||
      !isStrongServiceSecret(suppliedSecret) ||
      !(await secretsMatch(expectedSecret, suppliedSecret))
    ) {
      return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    }

    let event;
    try {
      event = clerkIdentitySyncEventSchema.parse(await request.json());
    } catch {
      return Response.json({ ok: false, error: "invalid_event" }, { status: 400 });
    }

    try {
      await ctx.runMutation(internal.users.applyClerkIdentityEvent, event);
      return Response.json({ ok: true });
    } catch {
      return Response.json({ ok: false, error: "identity_sync_failed" }, { status: 400 });
    }
  }),
});

function presenceHandler(namespace: "lobby" | "chapter") {
  return httpAction(async (ctx, request) => {
    const environment = process.env.APP_ENV;
    if (environment !== "development" && environment !== "test") {
      return boundaryError(404, "not_found");
    }
    if (!(await hasLobbyIngressSecret(request))) {
      return boundaryError(401, "unauthorized");
    }

    let event;
    try {
      const body = await readBoundedIngressBody(request, maxPresenceBytes);
      if (body === null) return boundaryError(413, "event_too_large");
      const schema = namespace === "chapter" ? chapterPresenceSchema : presenceSchema;
      event = schema.parse(JSON.parse(body));
    } catch {
      return boundaryError(400, "invalid_presence_event");
    }
    const now = Date.now();
    if (
      event.occurredAt > now ||
      now - event.occurredAt > maxEventAgeMs ||
      !event.roomName.startsWith(`st-${namespace}-${environment}-`)
    ) {
      return boundaryError(400, "invalid_presence_event");
    }

    try {
      const mutation =
        namespace === "chapter" ? internal.chapterPresence.ingest : internal.lobbyIngress.ingest;
      const accepted = await ctx.runMutation(mutation, event);
      return new Response(null, {
        status: accepted ? 200 : 204,
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      return error instanceof ConvexError
        ? boundaryError(400, "invalid_presence_event")
        : boundaryError(503, "presence_unavailable");
    }
  });
}

http.route({
  path: "/internal/livekit-lobby-presence",
  method: "POST",
  handler: presenceHandler("lobby"),
});

http.route({
  path: "/internal/livekit-chapter-presence",
  method: "POST",
  handler: presenceHandler("chapter"),
});

http.route({
  path: "/internal/livekit-chapter-segments",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const environment = process.env.APP_ENV;
    if (environment !== "development" && environment !== "test") {
      return boundaryError(404, "not_found");
    }
    if (!(await hasLobbyIngressSecret(request))) {
      return boundaryError(401, "unauthorized");
    }

    let event;
    try {
      const body = await readBoundedIngressBody(request, maxSegmentEventBytes);
      if (body === null) return boundaryError(413, "event_too_large");
      event = chapterSegmentSchema.parse(JSON.parse(body));
    } catch {
      return boundaryError(400, "invalid_segment_event");
    }
    const now = Date.now();
    if (
      event.occurredAt > now ||
      now - event.occurredAt > maxEventAgeMs ||
      !event.roomName.startsWith(`st-chapter-${environment}-`)
    ) {
      return boundaryError(400, "invalid_segment_event");
    }

    try {
      // Only the normalized publication/egress evidence reaches the mutation. The mutation owns
      // matching it to the current chapter recording and provider reconciliation.
      const accepted = await ctx.runMutation(internal.chapterSegments.ingest, event);
      return new Response(null, {
        status: accepted ? 200 : 204,
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      return error instanceof ConvexError
        ? boundaryError(400, "invalid_segment_event")
        : boundaryError(503, "segment_unavailable");
    }
  }),
});

http.route({
  path: "/internal/livekit-lobby-begin",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const environment = process.env.APP_ENV;
    if (environment !== "development" && environment !== "test") {
      return boundaryError(404, "not_found");
    }
    if (!(await hasLobbyIngressSecret(request))) {
      return boundaryError(401, "unauthorized");
    }

    let evidence;
    try {
      if (Number(request.headers.get("content-length")) > maxLobbyBeginBytes) {
        return boundaryError(413, "payload_too_large");
      }
      const body = await request.text();
      if (new TextEncoder().encode(body).length > maxLobbyBeginBytes) {
        return boundaryError(413, "payload_too_large");
      }
      evidence = lobbyBeginSchema.parse(JSON.parse(body));
    } catch {
      return boundaryError(400, "invalid_lobby_evidence");
    }

    try {
      // The SID is provider evidence supplied by the trusted web bridge, never by a browser.
      await ctx.runMutation(internal.adultLobby.begin, {
        ...evidence,
        callId: evidence.callId as Id<"callSessions">,
      });
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    } catch (error) {
      // A ConvexError aborts the transaction, so no room binding committed.
      return error instanceof ConvexError
        ? boundaryError(409, "lobby_begin_rejected")
        : boundaryError(503, "lobby_begin_unavailable");
    }
  }),
});

http.route({
  path: "/internal/chapter-composition",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const environment = process.env.APP_ENV;
    if (environment !== "development" && environment !== "test") {
      return boundaryError(404, "not_found");
    }
    const expected = process.env.CHAPTER_COMPOSITION_WORKER_SECRET;
    const authorization = request.headers.get("authorization");
    const supplied = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
    if (
      !isStrongServiceSecret(expected) ||
      !isStrongServiceSecret(supplied) ||
      supplied.length !== expected.length ||
      !(await secretsMatch(expected, supplied))
    ) {
      return boundaryError(401, "unauthorized");
    }
    let body: string | null;
    try {
      body = await readBoundedIngressBody(request, 256 * 1024);
      if (body === null) return boundaryError(413, "payload_too_large");
      if (!chapterCompositionCommandSchema.safeParse(JSON.parse(body)).success) {
        return boundaryError(400, "invalid_command");
      }
    } catch {
      return boundaryError(400, "invalid_command");
    }
    try {
      const result = await ctx.runMutation(internal.chapterComposition.execute, { body });
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    } catch {
      return boundaryError(503, "composition_unavailable");
    }
  }),
});

http.route({
  path: "/internal/chapter-vault/authorize-playback",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const { handlePlaybackAuthorization } = await import("./chapterVault");
    return handlePlaybackAuthorization(ctx, request);
  }),
});

const applyReplayUsage = makeFunctionReference<
  "mutation",
  { command: ReplayUsageCommand },
  boolean
>("replayUsage:apply");
const replayPlayedSchema = chapterPlaybackRequestSchema
  .pick({ chapterId: true, grantId: true })
  .strict();
const recordPlayback = makeFunctionReference<
  "mutation",
  z.infer<typeof replayPlayedSchema>,
  boolean
>("chapterVault:recordPlayback");
const replayGatewayHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const replayKeyPattern = /^[!-~]{32,256}$/;

async function hasReplayGatewayKey(request: Request, expected: string): Promise<boolean> {
  const supplied = request.headers.get("x-storytime-replay-gateway-key");
  return (
    supplied !== null &&
    supplied.length === expected.length &&
    replayKeyPattern.test(supplied) &&
    (await secretsMatch(expected, supplied))
  );
}

async function readReplayCommand<T>(request: Request, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const body = await readBoundedIngressBody(request, 1024);
    if (!body) return null;
    const parsed = schema.safeParse(JSON.parse(body));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function registerReplayGatewayRoute<T>(
  operation: "replay-usage" | "played",
  schema: z.ZodType<T>,
  execute: (ctx: ActionCtx, command: T) => Promise<boolean>,
) {
  http.route({
    path: `/internal/chapter-vault/${operation}`,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const denied = () =>
        Response.json({ code: "replay_denied" }, { status: 403, headers: replayGatewayHeaders });
      const unavailable = () =>
        Response.json(
          { code: "replay_unavailable" },
          { status: 503, headers: replayGatewayHeaders },
        );
      const expected = process.env.REPLAY_GATEWAY_KEY;
      if (!isStrongServiceSecret(expected) || !replayKeyPattern.test(expected))
        return unavailable();
      try {
        if (
          !(await hasReplayGatewayKey(request, expected)) ||
          !(await ctx.auth.getUserIdentity())
        ) {
          return denied();
        }
        const command = await readReplayCommand(request, schema);
        if (!command) {
          return Response.json(
            { code: "replay_request_invalid" },
            { status: 400, headers: replayGatewayHeaders },
          );
        }
        const accepted = await execute(ctx, command);
        return accepted === true
          ? Response.json(true, { headers: replayGatewayHeaders })
          : denied();
      } catch {
        return unavailable();
      }
    }),
  });
}

registerReplayGatewayRoute("replay-usage", replayUsageCommandSchema, (ctx, command) =>
  ctx.runMutation(applyReplayUsage, { command }),
);
registerReplayGatewayRoute("played", replayPlayedSchema, (ctx, command) =>
  ctx.runMutation(recordPlayback, command),
);

const resolveIllustrationSchema = z
  .object({
    callId: opaqueId,
    participantSid: z.string().regex(/^PA_[A-Za-z0-9_-]{1,253}$/),
    sceneVersion: z.number().int().positive().safe(),
  })
  .strict();

http.route({
  path: "/internal/chapter-turn/resolve-illustration",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const failure = (status: number, error: string) =>
      Response.json({ ok: false, error }, { status, headers: replayGatewayHeaders });
    if (!syntheticChapterTurnEnvironment(process.env)) return failure(404, "not_found");

    const expected = process.env.REPLAY_GATEWAY_KEY;
    if (!isStrongServiceSecret(expected) || !replayKeyPattern.test(expected))
      return failure(503, "illustration_unavailable");

    try {
      if (
        !/^Bearer \S+$/.test(request.headers.get("authorization") ?? "") ||
        !(await hasReplayGatewayKey(request, expected)) ||
        !(await ctx.auth.getUserIdentity())
      ) {
        return failure(403, "illustration_denied");
      }

      const command = await readReplayCommand(request, resolveIllustrationSchema);
      if (!command) return failure(400, "illustration_request_invalid");

      const result = await ctx.runQuery(internal.chapterTurns.resolveIllustration, command);
      if (result === null) return failure(403, "illustration_denied");
      const image = chapterIllustrationRequests.confirm.shape.image.safeParse(result);
      return image.success
        ? Response.json({ image: image.data }, { headers: replayGatewayHeaders })
        : failure(503, "illustration_unavailable");
    } catch {
      return failure(503, "illustration_unavailable");
    }
  }),
});

function registerChapterWorkerRoute<T>(
  namespace:
    | "chapter-retention"
    | "chapter-purge"
    | "processor-deletion"
    | "chapter-turn"
    | "chapter-room"
    | "call-notification"
    | "call-receipt",
  operation: string,
  schema: { parse: (value: unknown) => T },
  execute: (ctx: ActionCtx, args: T) => Promise<unknown>,
) {
  http.route({
    path: `/internal/${namespace}/${operation}`,
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      if (process.env.APP_ENV !== "development" && process.env.APP_ENV !== "test") {
        return boundaryError(404, "not_found");
      }
      if (namespace === "chapter-turn" && !syntheticChapterTurnEnvironment(process.env)) {
        return boundaryError(404, "not_found");
      }
      const expected = {
        "chapter-retention": process.env.CHAPTER_RETENTION_WORKER_SECRET,
        "chapter-purge": process.env.CHAPTER_PURGE_WORKER_SECRET,
        "processor-deletion": process.env.PROCESSOR_DELETION_WORKER_SECRET,
        "chapter-turn": process.env.CHAPTER_TURN_WORKER_SECRET,
        "chapter-room": process.env.STORYTIME_CHAPTER_ROOM_SECRET,
        "call-notification": process.env.CALL_NOTIFICATION_WORKER_SECRET,
        "call-receipt": process.env.CALL_NOTIFICATION_WORKER_SECRET,
      }[namespace];
      const authorization = request.headers.get("authorization");
      const supplied = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
      if (
        !isStrongServiceSecret(expected) ||
        (namespace === "chapter-room" &&
          expected === process.env.STORYTIME_LOBBY_SHUTDOWN_SECRET) ||
        !isStrongServiceSecret(supplied) ||
        supplied.length !== expected.length ||
        !(await secretsMatch(expected, supplied))
      )
        return boundaryError(401, "unauthorized");

      if (
        (namespace === "call-notification" ||
          namespace === "call-receipt" ||
          namespace === "processor-deletion") &&
        request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
      ) {
        return boundaryError(400, "invalid_command");
      }

      let args: T;
      try {
        const body = await readBoundedIngressBody(request, 16 * 1024);
        if (body === null) return boundaryError(413, "payload_too_large");
        args = schema.parse(JSON.parse(body));
      } catch {
        return boundaryError(400, "invalid_command");
      }
      try {
        const result = await execute(ctx, args);
        if (result instanceof Response) return result;
        return Response.json(result, {
          headers: { "cache-control": "no-store" },
        });
      } catch {
        return boundaryError(503, "worker_operation_unavailable");
      }
    }),
  });
}

registerChapterWorkerRoute(
  "chapter-room",
  "admit",
  chapterRoomAdmissionRequestSchema,
  (ctx, args) =>
    ctx.runMutation(internal.chapterProvision.admitPrepare, {
      ...args,
      intentId: args.intentId as Id<"chapterProvisionIntents">,
    }),
);
registerChapterWorkerRoute(
  "chapter-room",
  "settle",
  chapterRoomSettlementRequestSchema,
  async (ctx, args) => {
    const settled = await ctx.runMutation(internal.chapterProvision.settlePrepare, {
      ...args,
      intentId: args.intentId as Id<"chapterProvisionIntents">,
    });
    return settled ? { settled: true } : boundaryError(409, "room_settlement_rejected");
  },
);

const retention = internal.chapterRetention;
const retentionJob = <T extends { jobId: string }>(job: T) => ({
  ...job,
  jobId: job.jobId as Id<"chapterRetentionJobs">,
});

function registerRetentionRoute<T>(
  operation: keyof typeof chapterRetentionRequests,
  schema: { parse: (value: unknown) => T },
  execute: (ctx: ActionCtx, args: T) => Promise<unknown>,
) {
  registerChapterWorkerRoute("chapter-retention", operation, schema, execute);
}

const requests = chapterRetentionRequests;
registerRetentionRoute("capture-list", requests["capture-list"], (ctx, args) =>
  ctx.runQuery(retention.captureList, args),
);
registerRetentionRoute("capture-reserve", requests["capture-reserve"], (ctx, { manifest }) =>
  ctx.runMutation(retention.captureReserve, {
    manifest: {
      ...manifest,
      chapterId: manifest.chapterId as Id<"chapters">,
      callId: manifest.callId as Id<"callSessions">,
      familyId: manifest.familyId as Id<"families">,
      recordingId: manifest.recordingId as Id<"chapterRecordings">,
      segmentId: manifest.segmentId as Id<"chapterSegments">,
    },
  }),
);
registerRetentionRoute("capture-admit", requests["capture-admit"], (ctx, { intentId, metadata }) =>
  ctx.runMutation(retention.captureAdmit, {
    intentId: intentId as Id<"chapterCaptureIntents">,
    metadata: {
      ...metadata,
      recordingId: metadata.recordingId as Id<"chapterRecordings">,
      segmentId: metadata.segmentId as Id<"chapterSegments">,
    },
  }),
);
registerRetentionRoute("list", requests.list, (ctx, args) =>
  ctx.runQuery(retention.listReady, args),
);
registerRetentionRoute("claim", requests.claim, (ctx, args) =>
  ctx.runMutation(retention.claim, retentionJob(args)),
);
registerRetentionRoute("load", requests.load, (ctx, { job }) =>
  ctx.runQuery(retention.loadLease, { job: retentionJob(job) }),
);
registerRetentionRoute("heartbeat", requests.heartbeat, (ctx, { job }) =>
  ctx.runMutation(retention.heartbeat, { job: retentionJob(job) }),
);
registerRetentionRoute("fail", requests.fail, (ctx, { job, code }) =>
  ctx.runMutation(retention.fail, { job: retentionJob(job), code }),
);
registerRetentionRoute("commit", requests.commit, (ctx, { fence, receipt }) =>
  ctx.runMutation(retention.commit, {
    fence: { ...fence, job: retentionJob(fence.job) },
    receipt,
  }),
);

const purge = internal.chapterPurge;
const deletionId = opaqueId.transform((id) => id as Id<"chapterDeletionRequests">);
const purgeTargetId = opaqueId.transform((id) => id as Id<"chapterPurgeTargets">);
const purgeRequest = z.object({ deletionId }).strict();
const purgeFence = z
  .object({ deletionId, targetId: purgeTargetId, attempt: z.number().int().safe().positive() })
  .strict();
const purgeRequestFence = z.object({ fence: purgeFence }).strict();

registerChapterWorkerRoute(
  "chapter-purge",
  "list-ready",
  chapterPurgeCommandSchemas.listReady,
  (ctx, args) => ctx.runQuery(purge.listReady, args),
);
registerChapterWorkerRoute(
  "chapter-purge",
  "claim",
  purgeRequest.extend({ captureEnabled: z.boolean().optional() }),
  (ctx, args) => ctx.runMutation(purge.claim, args),
);
registerChapterWorkerRoute("chapter-purge", "heartbeat", purgeRequestFence, (ctx, args) =>
  ctx.runMutation(purge.heartbeat, args),
);
registerChapterWorkerRoute(
  "chapter-purge",
  "authorize",
  purgeRequestFence.extend({
    versionId: z
      .string()
      .regex(/^[A-Za-z0-9_.~+/=-]{1,1024}$/)
      .nullable(),
  }),
  (ctx, args) => ctx.runMutation(purge.authorize, args),
);
registerChapterWorkerRoute(
  "chapter-purge",
  "commit",
  chapterPurgeCommandSchemas.commit,
  (ctx, args) => ctx.runMutation(purge.commit, { ...args, fence: purgeFence.parse(args.fence) }),
);
registerChapterWorkerRoute("chapter-purge", "reconcile", purgeRequest, (ctx, args) =>
  ctx.runMutation(purge.reconcile, args),
);

const processorDeletion = internal.processorDeletion;
const processorDeletionLease = z
  .object({
    deletionId,
    targetId: opaqueId.transform((id) => id as Id<"chapterProcessorDeletionTargets">),
    attempt: z.number().int().safe().positive(),
  })
  .strict();
const processorDeletionRequest = z.object({ lease: processorDeletionLease }).strict();
const processorDeletionClaim = processorDeletionRequest
  .extend({ phase: z.enum(["request", "verify"]), task: processorDeletionTaskSchema })
  .nullable();

registerChapterWorkerRoute(
  "processor-deletion",
  "claim",
  z.object({ deletionId }).strict(),
  async (ctx, args) =>
    processorDeletionClaim.parse(await ctx.runMutation(processorDeletion.claim, args)),
);
registerChapterWorkerRoute(
  "processor-deletion",
  "authorize",
  processorDeletionRequest,
  (ctx, args) => ctx.runMutation(processorDeletion.authorize, args),
);
registerChapterWorkerRoute(
  "processor-deletion",
  "heartbeat",
  processorDeletionRequest,
  (ctx, args) => ctx.runMutation(processorDeletion.heartbeat, args),
);
registerChapterWorkerRoute(
  "processor-deletion",
  "settle",
  processorDeletionRequest.extend({ result: processorDeletionResultSchema }),
  (ctx, args) => ctx.runMutation(processorDeletion.settle, args),
);

function registerTurnRoute<T>(
  operation: keyof typeof chapterTurnProcessingRequests,
  schema: { parse: (value: unknown) => T },
  execute: (ctx: ActionCtx, args: T) => Promise<unknown>,
) {
  const path = operation === "listReady" ? "list-ready" : operation;
  registerChapterWorkerRoute("chapter-turn", path, schema, async (ctx, args) =>
    chapterTurnProcessingResponses[operation].parse(await execute(ctx, args)),
  );
}

const turnJobs = internal.chapterTurns;
const turnRequests = chapterTurnProcessingRequests;
const turnJobId = (jobId: string) => jobId as Id<"chapterTurnJobs">;
registerTurnRoute("listReady", turnRequests.listReady, (ctx, args) =>
  ctx.runMutation(turnJobs.listWorkerReady, args),
);
registerTurnRoute("claim", turnRequests.claim, (ctx, args) =>
  ctx.runMutation(turnJobs.claimWorker, { ...args, jobId: turnJobId(args.jobId) }),
);
registerTurnRoute("heartbeat", turnRequests.heartbeat, (ctx, args) =>
  ctx.runMutation(turnJobs.heartbeatWorker, { ...args, jobId: turnJobId(args.jobId) }),
);
registerTurnRoute("finish", turnRequests.finish, (ctx, args) =>
  ctx.runMutation(turnJobs.finishWorker, { ...args, jobId: turnJobId(args.jobId) }),
);
registerTurnRoute("fail", turnRequests.fail, (ctx, args) =>
  ctx.runMutation(turnJobs.failWorker, { ...args, jobId: turnJobId(args.jobId) }),
);

const illustrationResponse = z.object({ accepted: z.boolean() }).strict();
registerChapterWorkerRoute(
  "chapter-turn",
  "reserve-illustration",
  chapterIllustrationRequests.reserve,
  async (ctx, args) =>
    illustrationResponse.parse(
      await ctx.runMutation(turnJobs.reserveIllustration, {
        ...args,
        jobId: turnJobId(args.jobId),
      }),
    ),
);
registerChapterWorkerRoute(
  "chapter-turn",
  "confirm-illustration",
  chapterIllustrationRequests.confirm,
  async (ctx, args) =>
    illustrationResponse.parse(
      await ctx.runMutation(turnJobs.confirmIllustration, {
        ...args,
        jobId: turnJobId(args.jobId),
      }),
    ),
);

const notificationJobs = internal.callNotificationJobs;
registerChapterWorkerRoute(
  "call-notification",
  "list-due",
  callNotificationRequests.listDue,
  (ctx) => ctx.runQuery(notificationJobs.listDue, {}),
);
for (const [operation, mutation] of Object.entries({
  claim: notificationJobs.claim,
  heartbeat: notificationJobs.heartbeat,
  prepare: notificationJobs.prepare,
  "authorize-dispatch": notificationJobs.authorizeDispatch,
})) {
  registerChapterWorkerRoute(
    "call-notification",
    operation,
    callNotificationRequests.fence,
    (ctx, args) => ctx.runMutation(mutation, args),
  );
}
registerChapterWorkerRoute(
  "call-notification",
  "receipt",
  callNotificationRequests.receipt,
  async (ctx, args) => {
    await ctx.runMutation(notificationJobs.receipt, args);
    return null;
  },
);

const pushRegistration = internal.callPushRegistration;
registerChapterWorkerRoute(
  "call-notification",
  "resolve",
  callNotificationRequests.privateTarget,
  (ctx, args) => ctx.runAction(pushRegistration.resolve, args),
);
registerChapterWorkerRoute(
  "call-notification",
  "compare-clear",
  callNotificationRequests.privateTarget,
  (ctx, args) => ctx.runMutation(pushRegistration.compareClear, args),
);

const notificationReceipts = internal.callNotificationReceipts;
registerChapterWorkerRoute("call-receipt", "persist", callReceiptRequests.persist, (ctx, args) =>
  ctx.runMutation(notificationReceipts.persist, args),
);
registerChapterWorkerRoute("call-receipt", "list-due", callReceiptRequests.listDue, (ctx, args) =>
  ctx.runQuery(notificationReceipts.listDue, args),
);
registerChapterWorkerRoute("call-receipt", "claim", callReceiptRequests.claim, (ctx, args) =>
  ctx.runMutation(notificationReceipts.claim, args),
);
registerChapterWorkerRoute("call-receipt", "finish", callReceiptRequests.finish, (ctx, args) =>
  ctx.runMutation(notificationReceipts.finish, args),
);

export default http;
