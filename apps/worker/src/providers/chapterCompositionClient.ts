import { z } from "zod";
import {
  chapterCompositionCommandSchema,
  compositionDraftSchema,
  compositionFinalVerificationSchema,
  compositionLeaseSchema,
  compositionObjectSchema,
  compositionReceiptSchema,
  type ChapterCompositionCommand,
  type ChapterCompositionLease,
} from "../../../../packages/validators/src/chapterComposition";
import {
  chapterIllustrationLocalStoreIdSchema,
  chapterIllustrationRequests,
} from "../../../../packages/validators/src/chapterIllustration";
import { normalizeConvexSiteUrl } from "../../../../packages/validators/src/serviceBoundary";
import type {
  ChapterObject,
  ChapterObjectDraft,
  ReviewedChapterScene,
} from "../jobs/chapterAssets";
import type { ClosedChapterManifestSource } from "../jobs/chapterManifest";
import type { ChapterRenderReceipt } from "../jobs/chapterRender";

type FinalObjects = Pick<ChapterRenderReceipt, "video" | "captions" | "thumbnail">;
export type CompositionSnapshot = {
  lease: ChapterCompositionLease;
  leaseUntil: number;
  source: ClosedChapterManifestSource;
  scenes: readonly ReviewedChapterScene[];
  receipt: ChapterRenderReceipt | null;
  stageVerified: boolean;
  finalObjects: FinalObjects | null;
};
type Orphan = {
  orphanId: string;
  cleanupLeaseId: string;
  object: ChapterObjectDraft & Partial<Pick<ChapterObject, "objectVersion">>;
};
type ResponseByOperation = {
  claim: CompositionSnapshot | null;
  load: CompositionSnapshot | null;
  heartbeat: { leaseUntil: number } | null;
  assets: CompositionSnapshot | null;
  claimOrphan: Orphan | null;
} & Record<
  | "compute"
  | "intent"
  | "object"
  | "receipt"
  | "stageVerified"
  | "commit"
  | "fail"
  | "authorizeOrphan"
  | "completeOrphan",
  boolean
>;
type Operation = keyof ResponseByOperation;

export interface ChapterCompositionClient {
  execute<Command extends ChapterCompositionCommand>(
    command: Command,
    signal: AbortSignal,
  ): Promise<ResponseByOperation[Command["op"]]>;
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 8_000;
const ID = /^[A-Za-z0-9_.~-]{1,256}$/;
const reviewedScenesSchema = z
  .array(
    z
      .object({
        sceneVersion: z.number().int().min(1).max(48),
        turnId: z.string().regex(ID).optional(),
        art: z.enum(["garden", "ocean", "stars"]),
        caption: z.string(),
        speaker: z.literal("narrator"),
        interval: z
          .object({ startMs: z.number().int().nonnegative(), endMs: z.number().int().positive() })
          .strict(),
        illustration: z
          .object({
            image: chapterIllustrationRequests.confirm.shape.image,
            localStoreId: chapterIllustrationLocalStoreIdSchema,
          })
          .strict()
          .optional(),
      })
      .strict(),
  )
  .max(48);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function invalidResponse(): never {
  throw new Error("chapter_composition_response_invalid");
}

function parseSnapshot(value: unknown): CompositionSnapshot | null {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !isRecord(value.source) ||
    !isRecord(value.source.scope) ||
    !isRecord(value.source.chapter) ||
    !isRecord(value.source.recording) ||
    !isRecord(value.source.attempt) ||
    !isRecord(value.source.ledger) ||
    !Array.isArray(value.source.ledger.events) ||
    !Array.isArray(value.source.expectedSegments) ||
    !Array.isArray(value.source.verifiedSegments) ||
    !Array.isArray(value.source.assets) ||
    typeof value.stageVerified !== "boolean"
  )
    invalidResponse();

  const lease = compositionLeaseSchema.parse(value.lease);
  if (lease.attemptId !== value.source.attempt.id) invalidResponse();
  const { leaseUntil } = parseHeartbeat(value);
  const receipt = value.receipt === null ? null : compositionReceiptSchema.parse(value.receipt);
  const finalObjects = compositionFinalVerificationSchema.shape.finalObjects
    .nullable()
    .parse(value.finalObjects);
  // Manifest construction and materialization validate the ledger and reviewed records.
  return {
    lease,
    leaseUntil,
    source: value.source as unknown as ClosedChapterManifestSource,
    scenes: reviewedScenesSchema.parse(value.scenes),
    receipt,
    finalObjects,
    stageVerified: value.stageVerified,
  };
}

function parseHeartbeat(value: unknown) {
  if (
    !isRecord(value) ||
    typeof value.leaseUntil !== "number" ||
    !Number.isSafeInteger(value.leaseUntil)
  )
    invalidResponse();
  return { leaseUntil: value.leaseUntil };
}

function parseResponse(operation: Operation, value: unknown): ResponseByOperation[Operation] {
  switch (operation) {
    case "claim":
    case "load":
    case "assets":
      return parseSnapshot(value);
    case "heartbeat":
      return value === null ? null : parseHeartbeat(value);
    case "claimOrphan": {
      if (value === null) return null;
      if (
        !isRecord(value) ||
        typeof value.orphanId !== "string" ||
        !ID.test(value.orphanId) ||
        typeof value.cleanupLeaseId !== "string" ||
        !ID.test(value.cleanupLeaseId) ||
        !isRecord(value.object)
      )
        return invalidResponse();
      const object = Object.hasOwn(value.object, "objectVersion")
        ? compositionObjectSchema.parse(value.object)
        : compositionDraftSchema.parse(value.object);
      return { orphanId: value.orphanId, cleanupLeaseId: value.cleanupLeaseId, object };
    }
    default:
      return typeof value === "boolean" ? value : invalidResponse();
  }
}

async function readBoundedJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    return invalidResponse();
  }
  const reader = response.body?.getReader();
  if (!reader) return invalidResponse();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let body = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return invalidResponse();
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createChapterCompositionClient(
  siteUrl: string,
  secret: string,
  fetchRequest: typeof fetch = fetch,
): ChapterCompositionClient {
  const origin = normalizeConvexSiteUrl(siteUrl, { allowLocal: true });
  if (!origin || !/^[\x21-\x7E]{32,512}$/.test(secret))
    throw new Error("chapter_composition_service_configuration_invalid");
  const endpoint = new URL("/internal/chapter-composition", origin);
  return {
    async execute<Command extends ChapterCompositionCommand>(
      command: Command,
      signal: AbortSignal,
    ): Promise<ResponseByOperation[Command["op"]]> {
      try {
        signal.throwIfAborted();
        const parsed = chapterCompositionCommandSchema.parse(command);
        const response = await fetchRequest(endpoint, {
          method: "POST",
          headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
          body: JSON.stringify(parsed),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new Error("chapter_composition_service_unavailable");
        }
        return parseResponse(
          parsed.op,
          await readBoundedJson(response),
        ) as ResponseByOperation[Command["op"]];
      } catch {
        // Never surface request/response bodies, service URLs, or provider exceptions to logs.
        throw new Error("chapter_composition_service_request_failed");
      }
    },
  };
}
