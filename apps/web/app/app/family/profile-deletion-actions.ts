"use server";

import { auth, reverificationError } from "@clerk/nextjs/server";
import { profileDeletionRequestPayloadSchema } from "@storytime/validators";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import { normalizeWebOrigin } from "../../api/adult/reverification/config";
import { issueWebActionAuthorization } from "../../api/adult/reverification/issuer";
import { handoffKey, parseHandoff } from "../child-mode/pending";
import { sameSession } from "./model";
import {
  profileDeletionAction,
  profileDeletionEnabled,
  profileDeletionId,
  profileDeletionOptionsSchema,
  profileDeletionStatusSchema,
} from "./profile-deletion-model";
import type {
  ProfileDeletionFailure,
  ProfileDeletionOptions,
  ProfileDeletionResult,
  ProfileDeletionStatus,
} from "./profile-deletion-model";

const optionsPath = "profileDeletionOptions:list";
const statusPath = "profileDeletion:status";
const envelopes = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.unknown() }),
  z.object({ status: z.literal("error"), errorData: z.object({ code: z.string() }).optional() }),
]);
const backendFailures = new Map<string, ProfileDeletionFailure>([
  ["authentication_required", "denied"],
  ["child_mode_locked", "locked"],
  ["profile_deletion_denied", "denied"],
  ["profile_deletion_unavailable", "unavailable"],
  ["recent_authentication_required", "recent_auth"],
]);

class DeletionFailure extends Error {
  constructor(readonly reason: ProfileDeletionFailure) {
    super("Profile removal request failed");
  }
}

function failed(error: unknown): { ok: false; reason: ProfileDeletionFailure } {
  return { ok: false, reason: error instanceof DeletionFailure ? error.reason : "unavailable" };
}

async function requireSession(expectedSession: string) {
  const session = await auth();
  if (!session.userId || !sameSession(expectedSession, session.sessionId)) {
    throw new DeletionFailure("account_changed");
  }
  const jar = await cookies();
  if (parseHandoff(jar.get(handoffKey(expectedSession))?.value)) {
    throw new DeletionFailure("locked");
  }
  return session;
}

async function connect(expectedSession: string) {
  if (!profileDeletionEnabled(process.env)) throw new DeletionFailure("unavailable");
  const requestHeaders = await headers();
  const origin = normalizeWebOrigin(requestHeaders.get("origin") ?? undefined);
  const trusted = process.env.STORYTIME_WEB_ORIGINS?.split(",").map(normalizeWebOrigin);
  const site = requestHeaders.get("sec-fetch-site");
  if (!origin || !trusted?.includes(origin) || (site !== null && site !== "same-origin")) {
    throw new DeletionFailure("denied");
  }

  const session = await requireSession(expectedSession);
  const backend = new URL(process.env.NEXT_PUBLIC_CONVEX_URL ?? "");
  const local =
    backend.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(backend.hostname);
  if ((!local && backend.protocol !== "https:") || backend.href !== backend.origin + "/") {
    throw new DeletionFailure("unavailable");
  }
  const audience = session.sessionClaims?.aud;
  const token = await (audience === "convex" ||
  (Array.isArray(audience) && audience.includes("convex"))
    ? session.getToken()
    : session.getToken({ template: "convex" }));
  if (!token) throw new DeletionFailure("denied");
  const ordinaryToken = token;

  async function ensureCurrent() {
    if ((await requireSession(expectedSession)).userId !== session.userId) {
      throw new DeletionFailure("account_changed");
    }
  }

  async function send<T>(
    path: typeof optionsPath | typeof statusPath | typeof profileDeletionAction,
    args: Record<string, unknown>,
    schema: z.ZodType<T>,
    verifiedToken?: string,
  ) {
    const mutation = path === profileDeletionAction;
    if (mutation && !verifiedToken) throw new DeletionFailure("recent_auth");
    const response = await fetch(new URL(mutation ? "/api/mutation" : "/api/query", backend), {
      method: "POST",
      headers: {
        Authorization: "Bearer " + (verifiedToken ?? ordinaryToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) throw new DeletionFailure("denied");
    if (!response.ok && response.status !== 560) throw new DeletionFailure("unavailable");
    const reply = envelopes.parse(await response.json());
    if (reply.status === "error") {
      throw new DeletionFailure(backendFailures.get(reply.errorData?.code ?? "") ?? "unavailable");
    }
    if (!response.ok) throw new DeletionFailure("unavailable");
    return schema.parse(reply.value);
  }

  return {
    ensureCurrent,
    options: () => send(optionsPath, {}, profileDeletionOptionsSchema.nullable()),
    status: (profileId: string) =>
      send(statusPath, { profileId }, profileDeletionStatusSchema.nullable()),
    send,
  };
}

export async function readProfileDeletionOptions(
  sessionId: string,
): Promise<ProfileDeletionResult<ProfileDeletionOptions>> {
  try {
    const backend = await connect(sessionId);
    const value = await backend.options();
    await backend.ensureCurrent();
    return value ? { ok: true, value } : { ok: false, reason: "unavailable" };
  } catch (error) {
    return failed(error);
  }
}

export async function readProfileDeletionStatus(
  sessionId: string,
  input: unknown,
): Promise<ProfileDeletionResult<ProfileDeletionStatus | null>> {
  const profileId = profileDeletionId.safeParse(input);
  if (!profileId.success) return { ok: false, reason: "invalid" };
  try {
    const backend = await connect(sessionId);
    const value = await backend.status(profileId.data);
    await backend.ensureCurrent();
    return { ok: true, value };
  } catch (error) {
    return failed(error);
  }
}

function recentFailure(canPrompt: boolean) {
  return {
    ...(canPrompt === true ? reverificationError({ level: "first_factor", afterMinutes: 5 }) : {}),
    ok: false as const,
    reason: "recent_auth" as const,
  };
}

export async function submitProfileDeletion(
  sessionId: string,
  input: unknown,
  canPrompt = false,
): Promise<ProfileDeletionResult<ProfileDeletionStatus>> {
  const parsed = profileDeletionRequestPayloadSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const payload = parsed.data;
  try {
    const backend = await connect(sessionId);
    const status = await backend.status(payload.profileId);
    if (status) {
      await backend.ensureCurrent();
      return { ok: true, value: status };
    }
    const options = await backend.options();
    if (!options) return { ok: false, reason: "unavailable" };
    const saved = options.receipts.find(({ profileId }) => profileId === payload.profileId);
    if (saved) {
      await backend.ensureCurrent();
      return { ok: true, value: { status: saved.status, updatedAt: saved.updatedAt } };
    }
    if (!options.profiles.some(({ profileId }) => profileId === payload.profileId)) {
      return { ok: false, reason: "denied" };
    }

    const issued = await issueWebActionAuthorization({
      command: { action: profileDeletionAction, payload },
      expectedSession: sessionId,
    });
    await backend.ensureCurrent();
    if (!issued.ok) {
      switch (issued.code) {
        case "recent_authentication_required":
          return recentFailure(canPrompt);
        case "invalid_request":
          return { ok: false, reason: "invalid" };
        case "rate_limited":
          return { ok: false, reason: "rate_limited" };
        case "reverification_disabled":
        case "reverification_unavailable":
          return { ok: false, reason: "unavailable" };
      }
    }

    let value: ProfileDeletionStatus | null;
    try {
      value = await backend.send(
        profileDeletionAction,
        { ...payload, recentAuthProof: issued.recentAuthProof },
        profileDeletionStatusSchema,
        issued.convexToken,
      );
    } catch (error) {
      const failure = failed(error);
      if (failure.reason === "recent_auth") return recentFailure(canPrompt);
      if (failure.reason !== "unavailable") return failure;
      // A dropped or malformed write reply may conceal quarantine. Recover the original target only.
      value = await backend.status(payload.profileId).catch(() => null);
    }
    await backend.ensureCurrent();
    return value ? { ok: true, value } : { ok: false, reason: "uncertain" };
  } catch (error) {
    return failed(error);
  }
}
