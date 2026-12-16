import type { Auth } from "convex/server";

type Cohort = {
  mode: "hosted";
  issuer: string;
  adultIds: readonly string[];
  familyId: string;
  syntheticProfileId: string;
  expiresAt: number;
};
type Admission = Cohort | { mode: "local" } | { mode: "denied" };
type Participants = {
  familyId: string;
  profileId: string;
  callerAdultId: string;
  recipientAdultId: string;
};

const denied = { mode: "denied" } as const;
const local = { mode: "local" } as const;
const deploymentUrl = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.convex\.cloud$/;
const loopbackUrl = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?\/?$/;
const opaqueId = /^[A-Za-z0-9_-]{1,128}$/;
const cohortFields = [
  "version",
  "convexUrl",
  "issuer",
  "adultIds",
  "familyId",
  "syntheticProfileId",
  "expiresAt",
] as const;

function isOpaqueId(value: unknown): value is string {
  return typeof value === "string" && opaqueId.test(value);
}

function issuerOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 512) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      url.port === "" &&
      /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(url.hostname) &&
      (value === url.origin || value === `${url.origin}/`)
    ) {
      return url.origin;
    }
  } catch {
    return null;
  }
  return null;
}

/** Restriction is mandatory on hosted sandbox runtimes. The tuple is an operator attestation. */
export function readAdultBetaPolicy(now: number): Admission {
  const environment = process.env.APP_ENV;
  if (environment !== "test" && environment !== "development") return denied;
  const cloudUrl = process.env.CONVEX_CLOUD_URL;
  const cohortJson = process.env.STORYTIME_ADULT_BETA_COHORT;
  // Hosted Convex always supplies CONVEX_CLOUD_URL. Local fixtures may have no runtime URL.
  if (cohortJson === undefined && (cloudUrl === undefined || loopbackUrl.test(cloudUrl))) {
    return local;
  }
  if (
    environment !== "test" ||
    !cloudUrl ||
    !deploymentUrl.test(cloudUrl) ||
    !cohortJson ||
    cohortJson.length > 8192
  ) {
    return denied;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cohortJson);
  } catch {
    return denied;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== cohortFields.length ||
    !cohortFields.every((field) => Object.hasOwn(parsed, field))
  ) {
    return denied;
  }

  const { version, convexUrl, issuer, adultIds, familyId, syntheticProfileId, expiresAt } =
    parsed as Record<(typeof cohortFields)[number], unknown>;
  const origin = issuerOrigin(issuer);
  if (
    version !== 1 ||
    convexUrl !== cloudUrl ||
    origin === null ||
    origin !== issuerOrigin(process.env.CLERK_JWT_ISSUER_DOMAIN) ||
    !Array.isArray(adultIds) ||
    adultIds.length < 2 ||
    adultIds.length > 32 ||
    !adultIds.every(isOpaqueId) ||
    new Set(adultIds).size !== adultIds.length ||
    !isOpaqueId(familyId) ||
    !isOpaqueId(syntheticProfileId) ||
    !Number.isSafeInteger(now) ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= now
  ) {
    return denied;
  }
  return { mode: "hosted", issuer: origin, adultIds, familyId, syntheticProfileId, expiresAt };
}

export async function adultBetaActorAllowed(
  { auth }: { auth: Auth },
  adultId: string,
  policy = readAdultBetaPolicy(Date.now()),
) {
  if (policy.mode === "local") return true;
  if (policy.mode !== "hosted" || !policy.adultIds.includes(adultId)) return false;
  return issuerOrigin((await auth.getUserIdentity())?.issuer) === policy.issuer;
}

export function adultBetaParticipantsAllowed(participants: Participants, now: number) {
  const policy = readAdultBetaPolicy(now);
  if (policy.mode === "local") return true;
  return (
    policy.mode === "hosted" &&
    participants.familyId === policy.familyId &&
    participants.profileId === policy.syntheticProfileId &&
    participants.callerAdultId !== participants.recipientAdultId &&
    policy.adultIds.includes(participants.callerAdultId) &&
    policy.adultIds.includes(participants.recipientAdultId)
  );
}
