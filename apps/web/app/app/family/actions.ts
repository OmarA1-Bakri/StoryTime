"use server";

import { recentAuthPayloadSchema } from "@storytime/validators";
import { reverificationError } from "@clerk/nextjs/server";
import { revalidatePath } from "next/cache";
import {
  privacyExportCommandSchema,
  privacyExportLatestSchema,
} from "../../../../../packages/validators/src/privacyExport";
import {
  checkWebActionFreshness,
  issueWebActionAuthorization,
} from "../../api/adult/reverification/issuer";
import type { IssuanceResult } from "../../api/adult/reverification/issuer";
import { clerkBackend } from "./convex";
import {
  checkActivation,
  failure,
  privacyExportEnabled,
  runSetup,
  SetupFailure,
  setupRequestId,
} from "./model";
import type {
  AuthorizeRecentAuth,
  Backend,
  PrivacyExportDownloadResult,
  PrivacyExportReceipt,
  PrivacyExportResult,
  Result,
} from "./model";

const maxRetryAfterSeconds = 60;

function boundedRetry(seconds: number | undefined) {
  return seconds !== undefined && Number.isSafeInteger(seconds) && seconds > 0
    ? Math.min(seconds, maxRetryAfterSeconds)
    : maxRetryAfterSeconds;
}

function issuanceFailure(result: Extract<IssuanceResult, { ok: false }>): never {
  switch (result.code) {
    case "recent_authentication_required":
      throw new SetupFailure("recent_auth");
    case "rate_limited":
      throw new SetupFailure("rate_limited", boundedRetry(result.retryAfterSeconds));
    case "reverification_disabled":
    case "reverification_unavailable":
    case "invalid_request":
      throw new SetupFailure("unavailable");
  }
}

function actionFailure(error: unknown, canPrompt: boolean) {
  const result = failure(error);
  return canPrompt && result.reason === "recent_auth"
    ? { ...result, ...reverificationError({ level: "first_factor", afterMinutes: 5 }) }
    : result;
}

async function requireExportOwner(call: Backend, familyId: string) {
  const family = await call("families:getMine", { familyId });
  if (family?.familyId !== familyId) throw new SetupFailure("denied");
}

export async function readLatestPrivacyExport(
  sessionId: string,
  familyId: string,
): Promise<PrivacyExportResult> {
  if (!privacyExportEnabled(process.env)) return { ok: false, reason: "export_unavailable" };
  const target = privacyExportLatestSchema.safeParse({ familyId });
  if (!target.success) return { ok: false, reason: "invalid" };
  try {
    const call = await clerkBackend(sessionId);
    const receipt = await call("privacyExport:latest", target.data);
    if (receipt === null) await requireExportOwner(call, target.data.familyId);
    return { ok: true, receipt };
  } catch (error) {
    return failure(error);
  }
}

export async function submitPrivacyExport(
  sessionId: string,
  input: unknown,
  canPrompt: boolean,
): Promise<PrivacyExportResult<PrivacyExportReceipt>> {
  if (!privacyExportEnabled(process.env)) return { ok: false, reason: "export_unavailable" };
  const command = privacyExportCommandSchema.safeParse(input);
  if (!command.success) return { ok: false, reason: "invalid" };
  const payload = command.data;
  try {
    let mutationToken: string | undefined;
    const call = await clerkBackend(sessionId, () => mutationToken);
    await requireExportOwner(call, payload.familyId);
    const existing = await call("privacyExport:status", payload);
    if (existing !== null) {
      if (existing.requestId !== payload.requestId) throw new SetupFailure("unavailable");
      return { ok: true, receipt: existing };
    }
    const issued = await issueWebActionAuthorization({
      command: { action: "privacyExport:request", payload },
      expectedSession: sessionId,
    });
    if (!issued.ok) issuanceFailure(issued);
    mutationToken = issued.convexToken;
    const receipt = await call("privacyExport:request", {
      ...payload,
      recentAuthProof: issued.recentAuthProof,
    });
    if (receipt.requestId !== payload.requestId) throw new SetupFailure("unavailable");
    return { ok: true, receipt };
  } catch (error) {
    return actionFailure(error, canPrompt === true);
  }
}

export async function downloadPrivacyExport(
  sessionId: string,
  input: unknown,
  canPrompt: boolean,
): Promise<PrivacyExportDownloadResult> {
  if (!privacyExportEnabled(process.env)) return { ok: false, reason: "export_unavailable" };
  const command = privacyExportCommandSchema.safeParse(input);
  if (!command.success) return { ok: false, reason: "invalid" };
  const payload = command.data;
  try {
    let mutationToken: string | undefined;
    const call = await clerkBackend(sessionId, () => mutationToken);
    await requireExportOwner(call, payload.familyId);
    const issued = await issueWebActionAuthorization({
      command: { action: "privacyExportDelivery:download", payload },
      expectedSession: sessionId,
    });
    if (!issued.ok) issuanceFailure(issued);
    mutationToken = issued.convexToken;
    const snapshot = await call("privacyExportDelivery:download", {
      ...payload,
      recentAuthProof: issued.recentAuthProof,
    });
    return { ok: true, snapshot };
  } catch (error) {
    return actionFailure(error, canPrompt === true);
  }
}

export async function preflightSetupActivation(
  sessionId: string,
  familyId: string | undefined,
  requestId: string,
  reference: { grantId: FormDataEntryValue | null; expectedVersion: FormDataEntryValue | null },
  canPrompt: boolean,
) {
  try {
    if (!setupRequestId(null, requestId)) return { ok: false, reason: "invalid" } as const;
    const call = await clerkBackend(sessionId);
    const activation = await checkActivation(call, familyId, requestId, reference);
    if (!activation.ok) return activation;
    if (activation.committed) {
      revalidatePath("/app/family");
      return activation;
    }
    const fresh = await checkWebActionFreshness({ expectedSession: sessionId });
    if (!fresh.ok) issuanceFailure(fresh);
    return activation;
  } catch (error) {
    return actionFailure(error, canPrompt);
  }
}

export async function submitSetup(
  sessionId: string,
  familyId: string | undefined,
  requestId: string,
  previous: Result | null,
  form: FormData,
  canPrompt = false,
): Promise<Result> {
  try {
    const attempt = setupRequestId(form.get("requestId"), requestId);
    if (!attempt) return { ok: false, reason: "invalid" };
    let mutationToken: string | undefined;
    const call = await clerkBackend(sessionId, () => mutationToken);
    const authorizeRecentAuth: AuthorizeRecentAuth = async (action, payload) => {
      const command = recentAuthPayloadSchema.safeParse({ action, payload });
      if (!command.success) throw new SetupFailure("unavailable");
      const issued = await issueWebActionAuthorization({
        command: command.data,
        expectedSession: sessionId,
      });
      if (!issued.ok) issuanceFailure(issued);
      mutationToken = issued.convexToken;
      return issued.recentAuthProof;
    };
    const result = await runSetup(
      call,
      familyId,
      attempt,
      Object.fromEntries(form),
      undefined,
      // A retry after a failed response may hide a committed activation. Only then does the
      // action recover the original request receipt before anything is sent again.
      previous !== null && !previous.ok,
      authorizeRecentAuth,
    );
    if (result.ok) revalidatePath("/app/family");
    return result;
  } catch (error) {
    return actionFailure(error, canPrompt);
  }
}
