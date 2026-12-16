import {
  privacyExportCommandSchema,
  privacyExportStatusSchema,
} from "@storytime/validators/src/privacyExport";
import { privacyExportSnapshotSchema } from "@storytime/validators/src/privacyExportDelivery";
import { ConvexError } from "convex/values";
import type { z } from "zod";
import { AdultReverificationError, type ReverificationCommand } from "./adultReverification";
import type { FamilyId } from "./profileSetup";

export type PrivacyExportStatus = z.infer<typeof privacyExportStatusSchema>;
export type PrivacyExportTarget = { familyId: FamilyId; requestId: string };
export type PrivacyExportRequest = PrivacyExportTarget & { recentAuthProof: string };

type Failure =
  { kind: "retry"; message: string } | { kind: "denied" | "unavailable" } | { kind: "cancelled" };

type VerifiedExport = {
  target: PrivacyExportTarget;
  verify: (
    command: ReverificationCommand,
    send: (recentAuthProof: string) => Promise<unknown>,
  ) => Promise<unknown>;
  send: (request: PrivacyExportRequest) => Promise<unknown>;
  isActive: () => boolean;
};

export type PrivacyExportPreview = { json: string; expiresAt: number };

// Mirrors the synthetic_v1 archive lifetime in convex/lib/privacyExportJobs.ts.
const syntheticArchiveLifetimeMs = 15 * 60_000;

function exportErrorCode(error: unknown) {
  const data: unknown = error instanceof ConvexError ? error.data : undefined;
  return data && typeof data === "object" && "code" in data ? data.code : undefined;
}

export function isPrivacyExportEnabled(environment: string | undefined) {
  return environment === "development" || environment === "test";
}

export function readPrivacyExportStatus(value: unknown) {
  if (value === undefined || value === null) return value;
  const receipt = privacyExportStatusSchema.safeParse(value);
  if (!receipt.success) throw new Error("Invalid privacy export status");
  return receipt.data;
}

// The adult route unmounts when Convex disconnects. Retain only submitted UUIDs for the same
// authenticated client and session so a reconnect can recover the original command.
const pendingByClient = new WeakMap<object, { session: string; ids: Map<FamilyId, string> }>();

export function pendingPrivacyExport(client: object, session: string, familyId: FamilyId) {
  const pending = pendingByClient.get(client);
  return pending?.session === session ? pending.ids.get(familyId) : undefined;
}

export function rememberPrivacyExport(
  client: object,
  session: string,
  target: PrivacyExportTarget,
) {
  let pending = pendingByClient.get(client);
  if (pending?.session !== session) {
    pending = { session, ids: new Map() };
    pendingByClient.set(client, pending);
  }
  pending.ids.set(target.familyId, target.requestId);
}

export function forgetPrivacyExport(client: object, session: string, target: PrivacyExportTarget) {
  if (pendingPrivacyExport(client, session, target.familyId) === target.requestId)
    pendingByClient.get(client)?.ids.delete(target.familyId);
}

export async function submitPrivacyExport(
  input: VerifiedExport,
): Promise<{ kind: "accepted" } | Failure | null> {
  if (!input.isActive()) return null;
  const target = privacyExportCommandSchema.safeParse(input.target);
  if (!target.success) return { kind: "retry", message: "StoryTime couldn’t start this export." };
  const request: PrivacyExportTarget = {
    familyId: input.target.familyId,
    requestId: target.data.requestId,
  };
  let sent = false;
  try {
    const result = await input.verify(
      { action: "privacyExport:request", payload: target.data },
      (recentAuthProof) => {
        if (!input.isActive()) throw new AdultReverificationError("cancelled");
        sent = true;
        return input.send({ ...request, recentAuthProof });
      },
    );
    if (!input.isActive()) return null;
    const receipt = privacyExportStatusSchema.parse(result);
    if (receipt.requestId !== target.data.requestId) throw new Error("Unexpected export receipt");
    return { kind: "accepted" };
  } catch (error) {
    if (!input.isActive()) return null;
    if (!sent && error instanceof AdultReverificationError) {
      if (error.code === "reverification_cancelled") return { kind: "cancelled" };
      if (error.code === "reverification_session_changed") return { kind: "denied" };
      return { kind: "retry", message: error.message };
    }
    switch (exportErrorCode(error)) {
      case "privacy_export_denied":
        return { kind: "denied" };
      case "privacy_export_unavailable":
        return { kind: "unavailable" };
      case "privacy_export_rate_limited":
        return { kind: "retry", message: "Too many export requests. Try again later." };
      case "recent_authentication_required":
        return {
          kind: "retry",
          message: "Verify your adult account again to request an export.",
        };
    }
    return {
      kind: "retry",
      message: sent
        ? "StoryTime couldn’t confirm your export request. Retry to check or finish the same request."
        : "StoryTime couldn’t start verification. Check your connection and try again.",
    };
  }
}

export async function retrievePrivacyExport(
  input: VerifiedExport,
): Promise<
  | { kind: "preview"; preview: PrivacyExportPreview }
  | { kind: "expired" | "rate_limited" | "invalid" }
  | Failure
  | null
> {
  if (!input.isActive()) return null;
  const target = privacyExportCommandSchema.safeParse(input.target);
  if (!target.success) return { kind: "invalid" };
  try {
    const result = await input.verify(
      { action: "privacyExportDelivery:download", payload: target.data },
      (recentAuthProof) => {
        if (!input.isActive()) throw new AdultReverificationError("cancelled");
        return input.send({ ...input.target, recentAuthProof });
      },
    );
    if (!input.isActive()) return null;
    const snapshot = privacyExportSnapshotSchema.parse(result);
    const expiresAt = snapshot.requestedAt + syntheticArchiveLifetimeMs;
    if (!Number.isSafeInteger(expiresAt)) return { kind: "unavailable" };
    if (Date.now() >= expiresAt) return { kind: "expired" };
    return { kind: "preview", preview: { json: JSON.stringify(snapshot, null, 2), expiresAt } };
  } catch (error) {
    if (!input.isActive()) return null;
    if (error instanceof AdultReverificationError) {
      if (error.code === "reverification_cancelled") return { kind: "cancelled" };
      if (error.code === "reverification_session_changed") return { kind: "denied" };
      return { kind: "retry", message: error.message };
    }
    switch (exportErrorCode(error)) {
      case "privacy_export_denied":
        return { kind: "denied" };
      case "privacy_export_unavailable":
        return { kind: "unavailable" };
      case "privacy_export_request_invalid":
        return { kind: "invalid" };
      case "privacy_export_rate_limited":
        return { kind: "rate_limited" };
      case "recent_authentication_required":
        return { kind: "retry", message: "Verify your adult account again to view this export." };
      default:
        return {
          kind: "retry",
          message: "StoryTime couldn’t open your export. Check your connection and try again.",
        };
    }
  }
}
