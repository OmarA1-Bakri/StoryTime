import type { ChapterRoomAdmissionRequest } from "../../packages/validators/src/chapterRoomAdmission";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";

type Intent = Doc<"chapterProvisionIntents">;
type Binding = ChapterRoomAdmissionRequest["binding"];

export const uncertainPrepare = "prepare_outcome_uncertain";

export function hasUnresolvedChapterRoomPrepare(intent: Intent): boolean {
  if (intent.fenceReason === uncertainPrepare) return true;
  if (intent.roomGeneration !== undefined) return intent.prepareAdmission?.state === "ADMITTED";
  // Legacy workers could dispatch directly from a lease and retry under the same room name.
  return intent.attempt > 0 && (intent.operation === "prepare" || intent.attempt > 1);
}

export function hasNeverAdmittedChapterRoomPrepare(intent: Intent): boolean {
  return (
    intent.operation === "prepare" &&
    intent.roomSid === undefined &&
    intent.prepareAdmission?.state !== "READY" &&
    !hasUnresolvedChapterRoomPrepare(intent) &&
    (intent.roomGeneration !== undefined || intent.attempt === 0)
  );
}

export function fencedPrepareAdmission(intent: Intent): Intent["prepareAdmission"] {
  const admission = intent.prepareAdmission;
  return admission?.state === "READY" ? { ...admission, state: "FENCED" } : admission;
}

export async function fenceChapterRoomPrepare(ctx: MutationCtx, intent: Intent, now: number) {
  if (intent.operation !== "prepare" || intent.status === "COMPLETED") return;
  const prepareAdmission = fencedPrepareAdmission(intent);
  const fenceReason = hasUnresolvedChapterRoomPrepare(intent)
    ? uncertainPrepare
    : (intent.fenceReason ?? "authority_lost");
  if (
    intent.status === "DEAD_LETTER" &&
    intent.fenceReason === fenceReason &&
    prepareAdmission === intent.prepareAdmission
  ) {
    return;
  }
  await ctx.db.patch(intent._id, {
    status: "DEAD_LETTER",
    prepareAdmission,
    fenceReason,
    leaseExpiresAt: undefined,
    heartbeatAt: undefined,
    updatedAt: now,
  });
}

function bindingBytes(binding: Binding): string {
  return JSON.stringify([
    binding.environment,
    binding.callId,
    binding.chapterId,
    binding.authorityRevision,
    binding.chapterRoomName,
    binding.remoteParticipantId,
    binding.childParticipantId,
    binding.supervisorParticipantId,
  ]);
}

export function matchesChapterRoomAdmission(intent: Intent, command: ChapterRoomAdmissionRequest) {
  const admission = intent.prepareAdmission;
  return (
    command.intentId === intent._id &&
    command.roomGeneration === intent.roomGeneration &&
    intent.attempt === command.attempt &&
    admission?.attempt === command.attempt &&
    bindingBytes(admission.binding) === bindingBytes(command.binding)
  );
}

export async function roomBindingDigest(binding: Binding) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(bindingBytes(binding)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
