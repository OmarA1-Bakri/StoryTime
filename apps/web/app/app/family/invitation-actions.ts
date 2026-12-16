"use server";

import { reverificationError } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { normalizeWebOrigin } from "../../api/adult/reverification/config";
import { issueWebActionAuthorization } from "../../api/adult/reverification/issuer";
import { clerkBackend } from "./convex";
import {
  invitationCode,
  invitationScope,
  invitationsEnabled,
  memberRemovalAction,
  parseInvitationCommand,
} from "./invitation-model";
import type {
  DelegatedProfiles,
  InvitationCommand,
  InvitationDecision,
  InvitationManagement,
  InvitationProfileView,
  InvitationReceipt,
  InvitationResult,
  InvitationScope,
} from "./invitation-model";
import { failure, SetupFailure } from "./model";
import type { Backend } from "./model";

async function invitationBackend(session: string, token?: () => string | undefined) {
  if (!invitationsEnabled(process.env)) throw new SetupFailure("unavailable");
  const requestHeaders = await headers();
  const site = requestHeaders.get("sec-fetch-site");
  const origin = normalizeWebOrigin(requestHeaders.get("origin") ?? undefined);
  const trusted = process.env.STORYTIME_WEB_ORIGINS?.split(",").map(normalizeWebOrigin);
  if (!origin || !trusted?.includes(origin) || (site !== null && site !== "same-origin")) {
    throw new SetupFailure("denied");
  }
  return clerkBackend(session, token);
}

export async function readInvitationIdentity(
  session: string,
): Promise<InvitationResult<{ userId: string }>> {
  try {
    const call = await invitationBackend(session);
    return { ok: true, value: await call("invitationViews:self", {}) };
  } catch (error) {
    return failure(error);
  }
}

export async function prepareInvitationIdentity(
  session: string,
): Promise<InvitationResult<{ userId: string }>> {
  try {
    const call = await invitationBackend(session);
    if (!(await call("users:getCurrent", {}))) await call("users:ensureCurrentAdult", {});
    return { ok: true, value: await call("invitationViews:self", {}) };
  } catch (error) {
    return failure(error);
  }
}

async function ownsProfile(call: Backend, scope: InvitationScope) {
  const profiles = await call("profiles:listMine", {});
  return profiles.some(
    (profile) => profile._id === scope.profileId && profile.familyId === scope.familyId,
  );
}

async function readProfile(call: Backend, scope: InvitationScope): Promise<InvitationProfileView> {
  const owner = await ownsProfile(call, scope);
  const delegated = owner ? null : await call("invitationManagers:delegatedProfiles", {});
  if (
    !owner &&
    !delegated?.profiles.some(
      (profile) => profile.profileId === scope.profileId && profile.familyId === scope.familyId,
    )
  )
    throw new SetupFailure("denied");
  const { profileId } = scope;
  const [view, pending] = await Promise.all([
    call("invitationViews:forProfile", { profileId }),
    call("invitations:listPendingInvitations", { profileId }),
  ]);
  if (
    view.role !== (owner ? "owner" : "guardian") ||
    pending.some((invitation) => invitation.profileId !== profileId)
  )
    throw new SetupFailure("unavailable");
  return { ...view, adults: view.role === "owner" ? view.adults : [], pending };
}

export async function readDelegatedInvitationProfiles(
  session: string,
): Promise<InvitationResult<DelegatedProfiles>> {
  try {
    const call = await invitationBackend(session);
    return { ok: true, value: await call("invitationManagers:delegatedProfiles", {}) };
  } catch (error) {
    return failure(error);
  }
}

export async function readProfileInvitations(
  session: string,
  input: unknown,
): Promise<InvitationResult<InvitationProfileView>> {
  const scope = invitationScope.safeParse(input);
  if (!scope.success) return { ok: false, reason: "invalid" };
  try {
    return { ok: true, value: await readProfile(await invitationBackend(session), scope.data) };
  } catch (error) {
    return failure(error);
  }
}

export async function respondToInvitation(
  session: string,
  decision: InvitationDecision,
  input: unknown,
): Promise<InvitationResult<"accepted" | "declined">> {
  const code = invitationCode.safeParse(input);
  if (!code.success || (decision !== "accept" && decision !== "decline"))
    return { ok: false, reason: "invalid" };
  try {
    const call = await invitationBackend(session);
    const result =
      decision === "accept"
        ? await call("invitations:acceptInvitation", { token: code.data })
        : await call("invitations:declineInvitation", { token: code.data });
    return { ok: true, value: result.status };
  } catch (error) {
    return failure(error);
  }
}

function assertMatchingReceipt(command: InvitationCommand, receipt: InvitationReceipt) {
  if (receipt.requestId !== command.payload.requestId) throw new SetupFailure("unavailable");
  if (command.action === memberRemovalAction) {
    const { profileId, memberUserId, assignmentId, expectedUpdatedAt } = command.payload;
    if (
      !("assignmentId" in receipt) ||
      receipt.profileId !== profileId ||
      receipt.memberUserId !== memberUserId ||
      receipt.assignmentId !== assignmentId ||
      receipt.expectedUpdatedAt !== expectedUpdatedAt
    )
      throw new SetupFailure("unavailable");
    return;
  }
  if (!("action" in receipt) || receipt.action !== command.action) {
    throw new SetupFailure("unavailable");
  }
  if (
    command.action === "invitations:revokeInvitation" &&
    (receipt.invitationId !== command.payload.invitationId ||
      receipt.version !== command.payload.expectedVersion + 1)
  )
    throw new SetupFailure("unavailable");
  if (
    command.action === "invitations:resendInvitation" &&
    (receipt.action !== "invitations:resendInvitation" ||
      receipt.replacedInvitationId !== command.payload.invitationId ||
      receipt.invitationId === receipt.replacedInvitationId)
  )
    throw new SetupFailure("unavailable");
}

async function readStatus(
  call: Backend,
  scope: InvitationScope,
  command: InvitationCommand,
): Promise<InvitationManagement> {
  const args = { familyId: scope.familyId, requestId: command.payload.requestId };
  const receipt =
    command.action === memberRemovalAction
      ? await call("profileMembers:removalStatus", args)
      : await call("invitations:commandStatus", args);
  if (receipt) assertMatchingReceipt(command, receipt);
  return { ok: true, value: receipt ? { receipt } : null };
}

function parseManagement(input: unknown, target: unknown) {
  const scope = invitationScope.safeParse(target);
  const command = parseInvitationCommand(input);
  if (!scope.success || !command) return null;
  if ("profileId" in command.payload && command.payload.profileId !== scope.data.profileId)
    return null;
  return { scope: scope.data, command };
}

export async function recoverInvitationManagement(
  session: string,
  scopeInput: unknown,
  input: unknown,
): Promise<InvitationManagement> {
  const parsed = parseManagement(input, scopeInput);
  if (!parsed) return { ok: false, reason: "invalid" };
  try {
    const call = await invitationBackend(session);
    if (parsed.command.action === memberRemovalAction) {
      if (!(await ownsProfile(call, parsed.scope))) throw new SetupFailure("denied");
    } else {
      await readProfile(call, parsed.scope);
    }
    return await readStatus(call, parsed.scope, parsed.command);
  } catch (error) {
    return failure(error);
  }
}

export async function manageInvitation(
  session: string,
  scopeInput: unknown,
  input: unknown,
  canPrompt: boolean,
): Promise<InvitationManagement> {
  const parsed = parseManagement(input, scopeInput);
  if (!parsed) return { ok: false, reason: "invalid" };
  const { scope, command } = parsed;
  try {
    let token: string | undefined;
    const call = await invitationBackend(session, () => token);
    const { action, payload } = command;
    const removal = action === memberRemovalAction;
    if (removal && !(await ownsProfile(call, scope))) throw new SetupFailure("denied");
    const invitations = removal ? null : await readProfile(call, scope);
    const existing = await readStatus(call, scope, command);
    if (!existing.ok || existing.value) return existing;

    if (action === memberRemovalAction) {
      const view = await call("invitationViews:forProfile", { profileId: scope.profileId });
      if (view.role !== "owner") throw new SetupFailure("denied");
      if (
        !view.adults.some(
          (row) =>
            row.userId === payload.memberUserId &&
            row.assignmentId === payload.assignmentId &&
            row.updatedAt === payload.expectedUpdatedAt,
        )
      )
        throw new SetupFailure("stale");
    }
    if (
      "invitationId" in payload &&
      !invitations?.pending.some(
        (row) =>
          row.invitationId === payload.invitationId && row.version === payload.expectedVersion,
      )
    )
      return { ok: false, reason: "stale" };

    const issued = await issueWebActionAuthorization({ command, expectedSession: session });
    if (!issued.ok) {
      if (issued.code === "recent_authentication_required") {
        return {
          ok: false,
          reason: "recent_auth",
          ...(canPrompt === true
            ? reverificationError({ level: "first_factor", afterMinutes: 5 })
            : {}),
        };
      }
      if (issued.code === "rate_limited") {
        const wait = issued.retryAfterSeconds;
        return {
          ok: false,
          reason: "rate_limited",
          retryAfterSeconds:
            wait && Number.isSafeInteger(wait) && wait > 0 ? Math.min(wait, 60) : 60,
        };
      }
      return { ok: false, reason: "unavailable" };
    }
    token = issued.convexToken;
    try {
      const result = await call(action, { ...payload, recentAuthProof: issued.recentAuthProof });
      assertMatchingReceipt(command, result);
      if ("token" in result) {
        const { token: code, ...receipt } = result;
        return { ok: true, value: { receipt, code } };
      }
      return { ok: true, value: { receipt: result } };
    } catch (error) {
      const failed = failure(error);
      if (failed.reason !== "unavailable") return failed;
      // A timeout or invalid response may conceal a committed write. Read the original ID only.
      const recovered = await readStatus(call, scope, command).catch(failure);
      if (removal && !recovered.ok && recovered.reason === "denied") return recovered;
      return recovered?.ok && recovered.value ? recovered : { ok: false, reason: "uncertain" };
    }
  } catch (error) {
    return failure(error);
  }
}
