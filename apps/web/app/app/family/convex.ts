import { auth } from "@clerk/nextjs/server";
import { z } from "zod";
import { endpoints, failure, protectedEndpoints, sameSession, SetupFailure } from "./model";
import type { Backend, Endpoint, Grant, Profile } from "./model";

const envelope = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.unknown() }),
  z.object({
    status: z.literal("error"),
    errorData: z.object({ code: z.string() }).optional().catch(undefined),
  }),
]);

const errorReasons = new Map<string, SetupFailure["reason"]>([
  ["recent_authentication_required", "recent_auth"],
  ["consent_provider_unavailable", "provider"],
  ["consent_notice_stale", "stale"],
  ["consent_supersession_confirmation_required", "confirm_supersession"],
  ["provisional_slot_unavailable", "stale"],
  ["authentication_required", "denied"],
  ["adult_not_registered", "adult_not_registered"],
  ["adult_identity_inactive", "denied"],
  ["adult_identity_deleted", "denied"],
  ["family_missing", "denied"],
  ["membership_missing", "denied"],
  ["privacy_export_denied", "denied"],
  ["privacy_export_unavailable", "export_unavailable"],
  ["privacy_export_rate_limited", "rate_limited"],
  ["privacy_export_request_invalid", "invalid"],
  ["privacy_export_request_conflict", "invalid"],
  ["consent_subject_unavailable", "stale"],
  ["consent_grant_stale", "stale"],
  ["child_mode_locked", "child_mode_locked"],
  ["capability_denied", "denied"],
  ["invite_delegation_required", "denied"],
  ["invitation_manage_denied", "denied"],
  ["invitation_denied", "denied"],
  ["invitation_unavailable", "invitation_unavailable"],
  ["invitation_tenancy_invalid", "denied"],
  ["invitation_inviter_authority_invalid", "denied"],
  ["invitation_recipient_mismatch", "invalid"],
  ["invitation_token_invalid", "invalid"],
  ["invitation_command_invalid", "invalid"],
  ["invitation_request_conflict", "stale"],
  ["invitation_version_invalid", "stale"],
  ["invitation_not_found", "stale"],
  ["invitation_expired", "invitation_expired"],
  ["invitation_terminal", "invitation_terminal"],
  ["invitation_already_pending", "invitation_already_pending"],
  ["invitation_recipient_missing", "invitee_unavailable"],
  ["invitation_recipient_not_internal", "invitee_unavailable"],
  ["invitation_recipient_inactive", "invitee_unavailable"],
  ["invitation_recipient_self", "invitee_unavailable"],
  ["invitation_recipient_already_member", "invitee_unavailable"],
  ["invitation_membership_revoked", "denied"],
  ["invitation_grant_revoked", "denied"],
  ["member_removal_denied", "denied"],
  ["member_removal_invalid", "invalid"],
  ["member_removal_stale", "stale"],
  ["member_removal_request_conflict", "stale"],
  ["member_removal_unavailable", "unavailable"],
]);

function backendOrigin() {
  const parsed = z.string().url().safeParse(process.env.NEXT_PUBLIC_CONVEX_URL);
  if (!parsed.success) throw new SetupFailure("unavailable");
  const url = new URL(parsed.data);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const local = url.protocol === "http:" && loopback && process.env.APP_ENV !== "production";
  if (
    (url.protocol !== "https:" && !local) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new SetupFailure("unavailable");
  }
  return url.origin;
}

export async function clerkBackend(
  expectedSession: string,
  protectedToken?: () => string | undefined,
): Promise<Backend> {
  const session = await auth();
  if (!session.userId || !sameSession(expectedSession, session.sessionId)) {
    throw new SetupFailure("account_changed");
  }
  const origin = backendOrigin();
  const audience = session.sessionClaims?.aud;
  const defaultHasConvexAudience =
    audience === "convex" || (Array.isArray(audience) && audience.includes("convex"));
  let ordinaryToken: Promise<string | null> | undefined;

  return async <P extends Endpoint>(path: P, args: Parameters<Backend>[1]) => {
    const [kind, schema] = endpoints[path];
    const isProtected = (protectedEndpoints as readonly Endpoint[]).includes(path);
    const token = isProtected
      ? protectedToken?.()
      : await (ordinaryToken ??= defaultHasConvexAudience
          ? session.getToken()
          : session.getToken({ template: "convex" }));
    if (isProtected && !token) throw new SetupFailure("recent_auth");
    if (!token) throw new SetupFailure("unavailable");
    const response = await fetch(`${origin}/api/${kind}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) throw new SetupFailure("denied");
    // Convex uses 560 for application-level failures with a JSON envelope.
    if (!response.ok && response.status !== 560) throw new SetupFailure("unavailable");
    const body = envelope.safeParse(await response.json());
    if (!body.success) throw new SetupFailure("unavailable");
    if (body.data.status === "error") {
      throw new SetupFailure(errorReasons.get(body.data.errorData?.code ?? "") ?? "unavailable");
    }
    const value = schema.safeParse(body.data.value);
    if (!value.success) throw new SetupFailure("unavailable");
    return value.data;
  };
}

async function read<T>(promise: Promise<T>) {
  try {
    return { ok: true as const, value: await promise };
  } catch (error) {
    return failure(error);
  }
}

export function selectFamily(families: { _id: string }[], requested?: string) {
  return requested === undefined
    ? families[0]?._id
    : families.find((family) => family._id === requested)?._id;
}

export async function loadSetup(call: Backend, requested?: string) {
  const adult = await call("users:getCurrent", {});
  const families = adult ? await call("families:listMine", {}) : [];
  const familyId = selectFamily(families, requested);
  if (!familyId) return { families, familyId: undefined, denied: requested !== undefined } as const;

  const [versions, receipt, currentSlot, currentGrant, ownedProfiles] = await Promise.all([
    read(call("consentOps:noticeVersions", {})),
    read(call("consentOps:getCurrent", {})),
    read(call("childSlots:current", { familyId })),
    read(call("consentOps:current", { familyId })),
    read(call("profiles:listMine", {})),
  ]);

  const profiles = await Promise.all(
    (ownedProfiles.ok ? ownedProfiles.value : [])
      .filter((profile) => profile.familyId === familyId)
      .map(async (profile: Profile) => {
        const consent = await read(
          call("consentOps:current", { familyId, profileId: profile._id }),
        );
        return { id: profile._id, displayName: profile.displayName, consent };
      }),
  );

  return {
    families,
    familyId,
    versions,
    receipt,
    currentSlot,
    currentGrant,
    ownedProfiles: ownedProfiles.ok ? { ok: true as const } : ownedProfiles,
    profiles,
    checkedAt: Date.now(),
  };
}

export type SetupSnapshot = Awaited<ReturnType<typeof loadSetup>>;
export type GrantRead = Awaited<ReturnType<typeof read<Grant>>>;
