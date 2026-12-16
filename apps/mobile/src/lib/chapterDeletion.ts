import {
  chapterDeletionCommandSchema,
  chapterDeletionStatusSchema,
  type ChapterDeletionStatus,
} from "@storytime/validators/src/chapterDeletion";
import { ConvexError } from "convex/values";
import { AdultReverificationError, type ReverificationCommand } from "./adultReverification";

export type ChapterDeletionPayload = { chapterId: string; requestId: string };
type MutationArgs = ChapterDeletionPayload & { recentAuthProof: string };

export type ChapterDeletionFailure =
  | { kind: "verification"; message: string }
  | { kind: "denied" | "unavailable" | "unconfirmed" | "cancelled" };
type ChapterDeletionResult =
  { kind: "accepted"; status: ChapterDeletionStatus } | ChapterDeletionFailure;

export function readChapterDeletionStatus(value: unknown) {
  return chapterDeletionStatusSchema.nullable().parse(value);
}

export function latestChapterDeletionStatus(
  watched: ChapterDeletionStatus | null,
  receipt: ChapterDeletionStatus | null,
) {
  if (!watched || receipt?.status === "completed") return receipt;
  if (!receipt || watched.status === "completed" || watched.updatedAt >= receipt.updatedAt) {
    return watched;
  }
  return receipt;
}

export function chapterDeletionStatusMessage(status: ChapterDeletionStatus["status"]) {
  switch (status) {
    case "quarantined":
    case "purging":
      return "Chapter removal is in progress. Playback is unavailable.";
    case "partial":
      return "Some data still needs to be removed. Playback is unavailable. Check again for an update.";
    case "completed":
      return "Chapter removed.";
  }
}

export function createChapterDeletionAttempt(input: {
  payload: ChapterDeletionPayload;
  verify: (
    command: ReverificationCommand,
    send: (recentAuthProof: string) => Promise<unknown>,
  ) => Promise<unknown>;
  mutate: (args: MutationArgs) => Promise<unknown>;
  isActive: () => boolean;
}) {
  const payload = chapterDeletionCommandSchema.parse(input.payload);
  let running = false;

  return async (): Promise<ChapterDeletionResult | null> => {
    if (running || !input.isActive()) return null;
    running = true;
    let sent = false;
    try {
      const receipt = await input.verify(
        { action: "chapterDeletion:requestChapterDeletion", payload },
        (recentAuthProof) => {
          if (!input.isActive()) throw new AdultReverificationError("cancelled");
          sent = true;
          return input.mutate({ ...payload, recentAuthProof });
        },
      );
      if (!input.isActive()) return null;
      return { kind: "accepted", status: chapterDeletionStatusSchema.parse(receipt) };
    } catch (error) {
      if (!input.isActive()) return null;
      if (!sent && error instanceof AdultReverificationError) {
        if (error.code === "reverification_cancelled") return { kind: "cancelled" };
        if (error.code === "reverification_session_changed") return { kind: "denied" };
        return { kind: "verification", message: error.message };
      }
      const data: unknown = error instanceof ConvexError ? error.data : null;
      if (data && typeof data === "object" && "code" in data) {
        switch (data.code) {
          case "chapter_deletion_denied":
          case "vault_access_denied":
          case "device_revoked":
          case "device_binding_conflict":
          case "device_session_required":
            return { kind: "denied" };
          case "recent_authentication_required":
            return {
              kind: "verification",
              message: "Verify your adult account again to remove this chapter.",
            };
          case "chapter_deletion_call_unavailable":
            return {
              kind: "verification",
              message: "End the call before trying to remove this chapter again.",
            };
          case "chapter_deletion_request_conflict":
          case "chapter_deletion_request_invalid":
            return { kind: "unavailable" };
        }
      }
      return { kind: sent ? "unconfirmed" : "unavailable" };
    } finally {
      running = false;
    }
  };
}
