"use server";
import { auth, reverificationError } from "@clerk/nextjs/server";
import { z } from "zod";
import {
  chapterDeletionCommandSchema,
  chapterDeletionStatusSchema,
} from "@storytime/validators/src/chapterDeletion";
import {
  chapterVaultEntrySchema,
  chapterVaultPageSchema,
  chapterVaultScopeSchema,
  chapterVaultScopesSchema,
  chapterVaultStorageSchema,
} from "@storytime/validators/src/chapterVault";
import { issueWebActionAuthorization } from "../../api/adult/reverification/issuer";
import { failureFromCode } from "../calls/model";
import {
  continuationCommandSchema,
  continuationPreviewSchema,
  continuationStartedSchema,
  type ContinuationCommand,
  type ContinuationPreviewResult,
  type ContinuationStartResult,
} from "./continuation-model";
import type { DeletionResult, Selection, Snapshot } from "./model";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const selectionSchema = z
  .object({
    chapterId: id.optional(),
    scope: chapterVaultScopeSchema.optional(),
    cursor: z.string().min(1).max(8192).optional(),
  })
  .strict();
const denied = { kind: "denied" } as const;
const unavailable = { kind: "unavailable" } as const;

async function libraryConnection(expectedSession: string) {
  const session = await auth();
  if (!session.userId || !session.sessionId || session.sessionId !== expectedSession) throw denied;
  const origin = new URL(process.env.NEXT_PUBLIC_CONVEX_URL ?? "");
  const local =
    origin.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) &&
    ["development", "test"].includes(process.env.APP_ENV ?? "");
  if ((!local && origin.protocol !== "https:") || origin.href !== origin.origin + "/")
    throw unavailable;
  const aud = session.sessionClaims?.aud;
  const token = await (aud === "convex" || (Array.isArray(aud) && aud.includes("convex"))
    ? session.getToken()
    : session.getToken({ template: "convex" }));
  if (!token) throw denied;
  return { origin: origin.origin, token };
}

async function callConvex<T>(
  connection: Awaited<ReturnType<typeof libraryConnection>>,
  method: "query" | "mutation",
  path: string,
  args: Record<string, unknown>,
  schema: z.ZodType<T>,
) {
  const response = await fetch(connection.origin + "/api/" + method, {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(8000),
    headers: { Authorization: "Bearer " + connection.token, "Content-Type": "application/json" },
    body: JSON.stringify({
      path,
      args: [args],
      format: "convex_encoded_json",
    }),
  });
  if ([401, 403].includes(response.status)) throw denied;
  if (!response.ok && response.status !== 560) throw unavailable;
  const body = z
    .object({
      status: z.enum(["success", "error"]),
      value: z.unknown(),
      errorData: z.object({ code: z.string() }).nullish(),
    })
    .parse(await response.json());
  if (body.status === "error" && body.errorData) throw new ConvexFailure(body.errorData.code);
  if (!response.ok || body.status !== "success") throw unavailable;
  return schema.parse(body.value);
}

class ConvexFailure extends Error {
  constructor(readonly code: string) {
    super("Library request failed");
  }
}

function isDenied(error: unknown) {
  return (
    error === denied ||
    (error instanceof ConvexFailure &&
      ["vault_access_denied", "chapter_deletion_denied"].includes(error.code))
  );
}

function continuationFailure(error: unknown): ContinuationStartResult {
  if (isDenied(error)) return denied;
  if (error instanceof ConvexFailure) {
    if (error.code === "call_chapter_unavailable") return denied;
    if (error.code === "call_request_conflict") return { kind: "request_conflict" };
    switch (failureFromCode(error.code)) {
      case "session":
      case "denied":
      case "device":
      case "recipient":
      case "authority":
        return denied;
      case "stale":
        return { kind: "stale" };
      case "conflict":
        return { kind: "conflict" };
      case "invalid":
        return { kind: "invalid" };
    }
  }
  return unavailable;
}

export async function previewContinuation(
  expectedSession: string,
  chapterId: string,
): Promise<ContinuationPreviewResult> {
  if (!id.safeParse(chapterId).success) return denied;
  try {
    const connection = await libraryConnection(expectedSession);
    const preview = await callConvex(
      connection,
      "query",
      "chapterContinuation:preview",
      { chapterId },
      continuationPreviewSchema.nullable(),
    );
    return preview ? { kind: "preview", preview } : { kind: "empty" };
  } catch (error) {
    return continuationFailure(error).kind === "denied" ? denied : unavailable;
  }
}

export async function startContinuation(
  expectedSession: string,
  input: ContinuationCommand,
): Promise<ContinuationStartResult> {
  const command = continuationCommandSchema.safeParse(input);
  if (!command.success) return { kind: "invalid" };
  try {
    const connection = await libraryConnection(expectedSession);
    const receipt = await callConvex(
      connection,
      "mutation",
      "chapterContinuation:start",
      command.data,
      continuationStartedSchema,
    );
    return receipt.chapterId !== command.data.chapterId &&
      receipt.chapterNumber === command.data.expectedChapterNumber
      ? { kind: "started" }
      : unavailable;
  } catch (error) {
    return continuationFailure(error);
  }
}

export async function readVault(expectedSession: string, selection: Selection): Promise<Snapshot> {
  try {
    const input = selectionSchema.safeParse(selection);
    if (!input.success) return denied;
    const connection = await libraryConnection(expectedSession);
    return await vaultSnapshot(connection, input.data);
  } catch (error) {
    return isDenied(error) ? denied : unavailable;
  }
}

async function vaultSnapshot(
  connection: Awaited<ReturnType<typeof libraryConnection>>,
  input: Selection,
): Promise<Snapshot> {
  const query = <T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) =>
    callConvex(connection, "query", "chapterVault:" + name, args, schema);
  const { chapterId, scope: requested, cursor } = input;
  if (chapterId) {
    const entry = await query("detail", { chapterId }, chapterVaultEntrySchema.nullable());
    return entry?.chapterId === chapterId ? { kind: "detail", entry } : denied;
  }
  const scopes = await query("scopes", {}, chapterVaultScopesSchema);
  const scope = requested
    ? scopes.find((s) => s.familyId === requested.familyId && s.profileId === requested.profileId)
    : scopes[0];
  if (!scope) return requested ? denied : { kind: "list", scopes };
  const [page, storage] = await Promise.all([
    query(
      "list",
      { ...scope, paginationOpts: { cursor: cursor ?? null, numItems: 12 } },
      chapterVaultPageSchema,
    ),
    scope.profileId
      ? undefined
      : query("storage", { familyId: scope.familyId }, chapterVaultStorageSchema),
  ]);
  if (scope.profileId && page.page.some((entry) => entry.profileId !== scope.profileId))
    return denied;
  return { kind: "list", scope, scopes, page, storage };
}

function deletionStatus(
  connection: Awaited<ReturnType<typeof libraryConnection>>,
  chapterId: string,
) {
  return callConvex(
    connection,
    "query",
    "chapterDeletion:getChapterDeletionStatus",
    { chapterId },
    chapterDeletionStatusSchema.nullable(),
  );
}

export async function readChapter(expectedSession: string, chapterId: string): Promise<Snapshot> {
  try {
    if (!id.safeParse(chapterId).success) return denied;
    const connection = await libraryConnection(expectedSession);
    const status = await deletionStatus(connection, chapterId);
    return status ? { kind: "deletion", status } : await vaultSnapshot(connection, { chapterId });
  } catch (error) {
    return isDenied(error) ? denied : unavailable;
  }
}

function recentAuthFailure(canPrompt: boolean): DeletionResult {
  const result = { kind: "recent_auth" } as const;
  return canPrompt
    ? { ...result, ...reverificationError({ level: "first_factor", afterMinutes: 5 }) }
    : result;
}

export async function submitChapterDeletion(
  expectedSession: string,
  chapterId: string,
  requestId: string,
  canPrompt: boolean,
): Promise<DeletionResult> {
  const command = chapterDeletionCommandSchema.safeParse({ chapterId, requestId });
  if (!command.success) return { kind: "invalid" };
  let submitted = false;
  try {
    const connection = await libraryConnection(expectedSession);
    // The response might have been lost after admission. Recover the server status before
    // prompting again or issuing another mutation for this chapter.
    const status = await deletionStatus(connection, chapterId);
    if (status) return { kind: "deletion", status };
    const proof = await issueWebActionAuthorization({
      command: { action: "chapterDeletion:requestChapterDeletion", payload: command.data },
      expectedSession,
    });
    if (!proof.ok) {
      if (proof.code === "recent_authentication_required") return recentAuthFailure(canPrompt);
      if (proof.code === "rate_limited") return { kind: "rate_limited" };
      return { kind: "unavailable" };
    }
    submitted = true;
    return {
      kind: "deletion",
      status: await callConvex(
        { ...connection, token: proof.convexToken },
        "mutation",
        "chapterDeletion:requestChapterDeletion",
        { ...command.data, recentAuthProof: proof.recentAuthProof },
        chapterDeletionStatusSchema,
      ),
    };
  } catch (error) {
    if (isDenied(error)) return denied;
    if (error instanceof ConvexFailure) {
      switch (error.code) {
        case "recent_authentication_required":
          return recentAuthFailure(canPrompt);
        case "chapter_deletion_request_invalid":
        case "chapter_deletion_request_conflict":
          return { kind: "invalid" };
        case "chapter_deletion_call_unavailable":
          return { kind: "call_unavailable" };
      }
    }
    return submitted ? { kind: "uncertain" } : unavailable;
  }
}
