import { z } from "zod";
import { chapterDeletionCommandSchema } from "./chapterDeletion";
import { childModeReturnPayloadSchema } from "./childMode";
import { consentScopeSchema } from "./consentGrant";
import { privacyExportCommandSchema } from "./privacyExport";

export {
  childModeReturnPayloadSchema,
  childModeStateSchema,
  type ChildModeReturnPayload,
  type ChildModeState,
} from "./childMode";

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const expectedVersion = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER - 1);
const request = { familyId: opaqueId, requestId: opaqueId };
const target = { ...request, profileId: opaqueId.optional() };
const versionedGrant = {
  grantId: opaqueId,
  expectedVersion,
};
const noticeVersion = z
  .string()
  .min(1)
  .max(128)
  .refine((value) => value === value.trim());
const requestedConsent = {
  noticeVersion,
  privacyPolicyVersion: noticeVersion,
  termsVersion: noticeVersion,
  scopes: z
    .array(consentScopeSchema)
    .min(1)
    .max(consentScopeSchema.options.length)
    .refine((scopes) => new Set(scopes).size === scopes.length),
};
/**
 * Exact call command shared by adult-lobby verification and recording handoff. Both handlers bind
 * the same server-authoritative call identity, versions and explicit confirmation, but each command
 * is a distinct action so a proof for one can never authorize the other.
 */
const callConfirmation = {
  callId: opaqueId,
  expectedCallVersion: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER - 1),
  expectedAuthorityRevision: z
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER - 1),
  requestId: opaqueId,
  callerConfirmed: z.literal(true),
};

// Canonical lowercase UUIDv4, generated once for the intended request.
const uuidV4RequestId = z
  .string()
  .length(36)
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const accountDeletionRequestPayloadSchema = z
  .object({ requestId: uuidV4RequestId })
  .strict();

export const profileDeletionRequestPayloadSchema = z
  .object({ profileId: opaqueId, requestId: uuidV4RequestId })
  .strict();

const createInvitationPayloadSchema = z
  .object({ profileId: opaqueId, invitedUserId: opaqueId, requestId: uuidV4RequestId })
  .strict();
const versionedInvitationPayloadSchema = z
  .object({ invitationId: opaqueId, expectedVersion, requestId: uuidV4RequestId })
  .strict();

export const memberRemovalPayloadSchema = z
  .object({
    profileId: opaqueId,
    memberUserId: opaqueId,
    assignmentId: opaqueId,
    expectedUpdatedAt: z.number().int().nonnegative().safe(),
    requestId: uuidV4RequestId,
  })
  .strict();

export const recentAuthActionSchema = z.enum([
  "consentOps:begin",
  "consentOps:renew",
  "consentOps:withdraw",
  "profiles:activateFirst",
  "adultLobby:verify",
  "recordingOps:confirmHandoff",
  "chapterDeletion:requestChapterDeletion",
  "profileDeletion:request",
  "accountDeletion:request",
  "privacyExport:request",
  "privacyExportDelivery:download",
  "childMode:returnToAdult",
  "invitations:createInvitation",
  "invitations:revokeInvitation",
  "invitations:resendInvitation",
  "profileMembers:removeMember",
]);

// Strict payloads are rebuilt by Zod in schema order, so input property order does not affect the
// MAC. Values, including scope array order and the exact display name, are preserved.
export const recentAuthPayloadSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("consentOps:begin"),
      payload: z.object({ ...target, ...requestedConsent }).strict(),
    })
    .strict(),
  z
    .object({
      action: z.literal("consentOps:renew"),
      payload: z
        .object({
          ...request,
          profileId: opaqueId,
          ...versionedGrant,
          ...requestedConsent,
          confirmSupersession: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      action: z.literal("consentOps:withdraw"),
      payload: z.object({ ...target, ...versionedGrant }).strict(),
    })
    .strict(),
  z
    .object({
      action: z.literal("profiles:activateFirst"),
      payload: z
        .object({
          ...request,
          ...versionedGrant,
          displayName: z
            .string()
            .max(256)
            .refine((value) => {
              const name = value.trim();
              return (
                name.length >= 1 &&
                name.length <= 40 &&
                Array.from(name).every((character) => character >= " " && character !== "\u007f")
              );
            }),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      action: z.literal("adultLobby:verify"),
      payload: z.object(callConfirmation).strict(),
    })
    .strict(),
  z
    .object({
      action: z.literal("recordingOps:confirmHandoff"),
      payload: z.object(callConfirmation).strict(),
    })
    .strict(),
  z
    .object({
      action: z.literal("chapterDeletion:requestChapterDeletion"),
      payload: chapterDeletionCommandSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("profileDeletion:request"),
      payload: profileDeletionRequestPayloadSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("accountDeletion:request"),
      payload: accountDeletionRequestPayloadSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("privacyExport:request"),
      payload: privacyExportCommandSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("privacyExportDelivery:download"),
      payload: privacyExportCommandSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("childMode:returnToAdult"),
      payload: childModeReturnPayloadSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("invitations:createInvitation"),
      payload: createInvitationPayloadSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("invitations:revokeInvitation"),
      payload: versionedInvitationPayloadSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("invitations:resendInvitation"),
      payload: versionedInvitationPayloadSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("profileMembers:removeMember"),
      payload: memberRemovalPayloadSchema,
    })
    .strict(),
]);

export type RecentAuthAction = z.infer<typeof recentAuthActionSchema>;
export type RecentAuthCommand = z.infer<typeof recentAuthPayloadSchema>;
export type RecentAuthPayload<Action extends RecentAuthAction> = Extract<
  RecentAuthCommand,
  { action: Action }
>["payload"];

const identitySchema = z
  .object({
    issuer: z
      .string()
      .url()
      .max(512)
      .refine((value) => value.startsWith("https://") && value === value.trim()),
    subject: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
    sid: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
  })
  .strict();
const environmentSchema = z.enum(["development", "test", "preview", "production"]);
const epochMs = z.number().int().nonnegative().safe();
const epochSeconds = z
  .number()
  .int()
  .positive()
  .max(Math.floor(Number.MAX_SAFE_INTEGER / 1000));
const factorClaimsSchema = z.object({
  fva: z.tuple([z.number().int().nonnegative().safe(), z.number().int().min(-1).safe()]),
  iat: epochSeconds,
  exp: epochSeconds,
});

export type RecentAuthIdentity = z.infer<typeof identitySchema>;

type ProofBinding = {
  /** The server-only STORYTIME_REAUTH_SECRET, generated with at least 256 bits of entropy. */
  key: string | undefined;
  /** Extracted server-side from the verified authentication context. */
  identity: RecentAuthIdentity;
  environment: string | undefined;
  action: RecentAuthAction;
  /** Exact command arguments, excluding recentAuthProof. */
  payload: unknown;
  nowMs: number;
};

const minuteMs = 60_000;
const maxFactorAgeMs = 5 * minuteMs;
const maxProofLifetimeMs = 60_000;
const proofPattern =
  /^(v1|v2)\.(0|[1-9][0-9]{0,15})\.(0|[1-9][0-9]{0,15})\.(?:(0|[1-9][0-9]{0,15})\.)?([0-9a-f]{32})\.([0-9a-f]{64})$/;

function proofTiming(claims: unknown, nowMs: number) {
  const parsed = factorClaimsSchema.safeParse(claims);
  if (!parsed.success) return null;

  const {
    fva: [firstFactorAge],
    iat,
    exp,
  } = parsed.data;
  const issuedAtMs = iat * 1000;
  if (issuedAtMs > nowMs || firstFactorAge >= 5) return null;

  // Clerk reports whole minutes at token issuance. Reserve one full minute for rounding, and
  // anchor the upper age bound to iat so time spent using a cached token counts against freshness.
  const factorLowerBoundMs = issuedAtMs - (firstFactorAge + 1) * minuteMs;
  const expiry = Math.min(
    nowMs + maxProofLifetimeMs,
    factorLowerBoundMs + maxFactorAgeMs,
    exp * 1000,
  );
  return Number.isSafeInteger(expiry) && expiry > nowMs ? { expiry, factorLowerBoundMs } : null;
}

function parseProofForAction(proof: string, action: RecentAuthAction) {
  const match = proofPattern.exec(proof);
  if (!match || match[0] !== proof) return null;
  const [, version, , , factorTime] = match;
  const isReturn = action === "childMode:returnToAdult";
  return version === (isReturn ? "v2" : "v1") && (factorTime !== undefined) === isReturn
    ? match
    : null;
}

/** Checks the wire format only. Authorization requires server verification of the MAC. */
export function isRecentAuthProofForAction(proof: string, action: RecentAuthAction): boolean {
  return parseProofForAction(proof, action) !== null;
}

function parseBinding(input: ProofBinding) {
  if (
    !epochMs.safeParse(input.nowMs).success ||
    typeof input.key !== "string" ||
    !input.key.trim()
  ) {
    return null;
  }
  const keyBytes = new TextEncoder().encode(input.key);
  if (keyBytes.length < 32) return null;

  const command = recentAuthPayloadSchema.safeParse({
    action: input.action,
    payload: input.payload,
  });
  const identity = identitySchema.safeParse(input.identity);
  const environment = environmentSchema.safeParse(input.environment);
  if (!command.success || !identity.success || !environment.success) return null;

  return {
    keyBytes,
    command: command.data,
    identity: identity.data,
    environment: environment.data,
  };
}

function proofMessage(binding: NonNullable<ReturnType<typeof parseBinding>>, header: string) {
  return new TextEncoder().encode(
    JSON.stringify([
      "StoryTime recent adult authentication",
      header,
      binding.environment,
      binding.identity.issuer,
      binding.identity.subject,
      binding.identity.sid,
      binding.command.action,
      binding.command.payload,
    ]),
  );
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const hmac = { name: "HMAC", hash: "SHA-256" };

/** Call only after verifying the Clerk session token and extracting both identity and claims from it. */
export async function issueRecentAuthProof(
  input: ProofBinding & { claims: unknown },
): Promise<string | null> {
  try {
    const binding = parseBinding(input);
    if (!binding) return null;
    const timing = proofTiming(input.claims, input.nowMs);
    if (timing === null) return null;
    const { expiry, factorLowerBoundMs } = timing;

    const nonce = hex(crypto.getRandomValues(new Uint8Array(16)));
    let header = `v1.${input.nowMs}.${expiry}.${nonce}`;
    if (binding.command.action === "childMode:returnToAdult") {
      if (factorLowerBoundMs < 0) return null;
      header = `v2.${input.nowMs}.${expiry}.${factorLowerBoundMs}.${nonce}`;
    }
    const key = await crypto.subtle.importKey("raw", binding.keyBytes, hmac, false, ["sign"]);
    const mac = await crypto.subtle.sign(hmac, key, proofMessage(binding, header));
    return `${header}.${hex(new Uint8Array(mac))}`;
  } catch {
    return null;
  }
}

/** After verification, SHA-256 of the UTF-8 proof gives a canonical receipt key. Store only that
 * digest with the authorized write in the same transaction to enforce single use. */
export async function verifyRecentAuthProof(
  input: ProofBinding & {
    proof: unknown;
    /** Required for adult return. Read only from the server's current session lock. */
    factorVerifiedAfterMs?: number | undefined;
  },
): Promise<boolean> {
  try {
    if (typeof input.proof !== "string") return false;
    const match = parseProofForAction(input.proof, input.action);
    if (!match) return false;

    const [, , issuedText, expiryText, factorTime, , macText] = match;
    const issued = Number(issuedText);
    const expiry = Number(expiryText);
    if (
      !Number.isSafeInteger(issued) ||
      !Number.isSafeInteger(expiry) ||
      issued > input.nowMs ||
      expiry <= input.nowMs ||
      expiry <= issued ||
      expiry - issued > maxProofLifetimeMs
    ) {
      return false;
    }
    if (input.action === "childMode:returnToAdult") {
      const handoff = epochMs.safeParse(input.factorVerifiedAfterMs);
      const factor = epochMs.safeParse(Number(factorTime));
      if (
        !handoff.success ||
        !factor.success ||
        factor.data <= handoff.data ||
        factor.data > issued
      ) {
        return false;
      }
    }

    const binding = parseBinding(input);
    if (!binding) return false;
    const header = input.proof.slice(0, -(macText.length + 1));
    const mac = Uint8Array.from({ length: 32 }, (_, i) =>
      Number.parseInt(macText.slice(i * 2, i * 2 + 2), 16),
    );
    const key = await crypto.subtle.importKey("raw", binding.keyBytes, hmac, false, ["verify"]);
    return await crypto.subtle.verify(hmac, key, mac, proofMessage(binding, header));
  } catch {
    return false;
  }
}
