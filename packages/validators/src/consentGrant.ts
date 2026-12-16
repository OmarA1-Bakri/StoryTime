import { z } from "zod";

const identifier = z
  .string()
  .min(1)
  .refine((value) => value === value.trim());
const version = z.number().int().positive().safe();
const timestamp = z.number().int().nonnegative().safe();

export const consentScopeSchema = z.enum([
  "child_session",
  "chapter_capture",
  "submitted_turn_processing",
  "private_replay",
]);

const scopes = z
  .array(consentScopeSchema)
  .min(1)
  .refine((items) => {
    return new Set(items).size === items.length;
  });

const provider = z
  .object({
    mode: z.enum(["mock", "live"]),
    providerId: identifier,
    method: identifier,
  })
  .strict();

const configuration = z
  .object({
    noticeVersion: identifier,
    termsVersion: identifier,
    jurisdictionConfigVersion: identifier,
    scopeVersion: identifier,
    provider,
  })
  .strict();

const subject = z.object({ familyId: identifier, childProfileId: identifier }).strict();

const grant = subject.extend({
  schemaVersion: z.literal(1),
  grantId: identifier,
  previousGrantId: identifier.optional(),
  guardianAdultId: identifier,
  version,
  updatedAt: timestamp,
});

const pending = grant.extend({
  configuration,
  scopes,
  attemptId: identifier,
  attemptExpiresAt: timestamp,
});

const verified = pending.extend({
  evidenceRef: identifier,
  verifiedAt: timestamp,
  expiresAt: timestamp.nullable(),
});

export const consentGrantSchema = z.discriminatedUnion("status", [
  grant.extend({ status: z.literal("NOT_STARTED") }),
  pending.extend({ status: z.literal("PENDING") }),
  pending.extend({
    status: z.literal("REJECTED"),
    reason: z.enum(["provider_rejected", "attempt_expired"]),
  }),
  verified.extend({ status: z.literal("VERIFIED") }),
  verified.extend({ status: z.literal("SUPERSEDED") }),
  verified.extend({ status: z.literal("EXPIRED") }),
  verified.extend({ status: z.literal("REVOKED"), withdrawnAt: timestamp }),
]);

export type ConsentGrant = z.infer<typeof consentGrantSchema>;

const currentPolicy = configuration.extend({
  environment: z.enum(["development", "preview", "production"]),
  allowedScopes: scopes,
});

export const consentAuthorityContextSchema = subject.extend({
  now: timestamp,
  policy: currentPolicy,
  requiredScopes: scopes,
});

type ConsentConfiguration = z.infer<typeof configuration>;
type ConsentPolicy = z.infer<typeof currentPolicy>;

function configurationMatches(actual: ConsentConfiguration, policy: ConsentPolicy): boolean {
  return (
    actual.noticeVersion === policy.noticeVersion &&
    actual.termsVersion === policy.termsVersion &&
    actual.jurisdictionConfigVersion === policy.jurisdictionConfigVersion &&
    actual.scopeVersion === policy.scopeVersion &&
    actual.provider.mode === policy.provider.mode &&
    actual.provider.providerId === policy.provider.providerId &&
    actual.provider.method === policy.provider.method
  );
}

export type ConsentAuthorityDecision =
  | { allowed: true; grantId: string; grantVersion: number; verifiedAt: number }
  | {
      allowed: false;
      reason:
        | "invalid_input"
        | "missing_grant"
        | "not_verified"
        | "subject_mismatch"
        | "invalid_evidence_time"
        | "expired"
        | "mock_in_production"
        | "policy_changed"
        | "scope_missing";
    };

/** Read the authoritative current grant and policy in the same server operation as the gate. */
export function evaluateConsentAuthority(
  record: unknown,
  context: unknown,
): ConsentAuthorityDecision {
  const expected = consentAuthorityContextSchema.safeParse(context);
  if (!expected.success) return { allowed: false, reason: "invalid_input" };
  if (record == null) return { allowed: false, reason: "missing_grant" };
  const parsed = consentGrantSchema.safeParse(record);
  if (!parsed.success) return { allowed: false, reason: "invalid_input" };
  const grant = parsed.data;
  const { familyId, childProfileId, now, policy, requiredScopes } = expected.data;

  if (grant.familyId !== familyId || grant.childProfileId !== childProfileId) {
    return { allowed: false, reason: "subject_mismatch" };
  }
  if (grant.status !== "VERIFIED") return { allowed: false, reason: "not_verified" };
  if (
    grant.verifiedAt >= grant.attemptExpiresAt ||
    grant.verifiedAt > grant.updatedAt ||
    grant.updatedAt > now ||
    (grant.expiresAt !== null && grant.expiresAt <= grant.verifiedAt)
  ) {
    return { allowed: false, reason: "invalid_evidence_time" };
  }
  if (grant.expiresAt !== null && now >= grant.expiresAt) {
    return { allowed: false, reason: "expired" };
  }
  if (policy.environment === "production" && grant.configuration.provider.mode === "mock") {
    return { allowed: false, reason: "mock_in_production" };
  }
  if (
    !configurationMatches(grant.configuration, policy) ||
    !grant.scopes.every((scope) => policy.allowedScopes.includes(scope))
  ) {
    return { allowed: false, reason: "policy_changed" };
  }
  if (!requiredScopes.every((scope) => grant.scopes.includes(scope))) {
    return { allowed: false, reason: "scope_missing" };
  }
  return {
    allowed: true,
    grantId: grant.grantId,
    grantVersion: grant.version,
    verifiedAt: grant.verifiedAt,
  };
}

const attempt = z.object({
  configuration,
  scopes,
  attemptId: identifier,
  attemptExpiresAt: timestamp,
});
const command = z.discriminatedUnion("action", [
  attempt.extend({ action: z.literal("begin") }).strict(),
  z
    .object({
      action: z.literal("verify"),
      attemptId: identifier,
      evidenceRef: identifier,
      expiresAt: timestamp.nullable(),
    })
    .strict(),
  z.object({ action: z.literal("reject"), attemptId: identifier }).strict(),
  z.object({ action: z.literal("expire") }).strict(),
  z
    .object({
      action: z.literal("supersede"),
      scopeChange: z
        .object({ scopes, confirmed: z.literal(true) })
        .strict()
        .optional(),
    })
    .strict(),
  z.object({ action: z.literal("withdraw"), guardianAdultId: identifier }).strict(),
]);

const transition = z
  .object({
    commandVersion: z.literal(1),
    grantId: identifier,
    expectedVersion: version,
    expectedStatus: z.enum([
      "NOT_STARTED",
      "PENDING",
      "VERIFIED",
      "REJECTED",
      "SUPERSEDED",
      "EXPIRED",
      "REVOKED",
    ]),
    requestId: identifier,
    requestPreviouslyApplied: z.boolean(),
    now: timestamp,
    policy: currentPolicy,
    command,
  })
  .strict();

export type ConsentGrantTransitionInput = z.infer<typeof transition>;
export type ConsentGrantTransitionDecision =
  | { ok: true; grant: ConsentGrant; requestId: string; authorityLost: boolean }
  | {
      ok: false;
      reason:
        | "invalid_input"
        | "duplicate"
        | "stale"
        | "invalid_transition"
        | "attempt_expired"
        | "attempt_mismatch"
        | "evidence_denied"
        | "guardian_mismatch";
    };

/** Caller authenticates the actor/provider, reads the request receipt, and commits the result,
 * receipt, audit event and any authority-loss cascade in one compare-and-set transaction. */
export function decideConsentGrantTransition(
  record: unknown,
  input: unknown,
): ConsentGrantTransitionDecision {
  const parsedRecord = consentGrantSchema.safeParse(record);
  const parsedInput = transition.safeParse(input);
  if (!parsedRecord.success || !parsedInput.success) return { ok: false, reason: "invalid_input" };
  const current = parsedRecord.data;
  const { command, policy, now, requestId, expectedStatus, expectedVersion } = parsedInput.data;
  if (current.grantId !== parsedInput.data.grantId) return { ok: false, reason: "stale" };
  if (parsedInput.data.requestPreviouslyApplied) return { ok: false, reason: "duplicate" };
  if (
    current.version !== expectedVersion ||
    current.status !== expectedStatus ||
    now < current.updatedAt
  ) {
    return { ok: false, reason: "stale" };
  }
  if (!Number.isSafeInteger(current.version + 1)) return { ok: false, reason: "invalid_input" };

  const persist = (next: ConsentGrant): ConsentGrantTransitionDecision => ({
    ok: true,
    grant: { ...next, version: current.version + 1, updatedAt: now },
    requestId,
    authorityLost: current.status === "VERIFIED" && next.status !== "VERIFIED",
  });

  switch (command.action) {
    case "begin": {
      if (current.status !== "NOT_STARTED") break;
      const { configuration, scopes, attemptId, attemptExpiresAt } = command;
      if (attemptExpiresAt <= now) return { ok: false, reason: "attempt_expired" };
      if (
        !configurationMatches(configuration, policy) ||
        !scopes.every((scope) => policy.allowedScopes.includes(scope)) ||
        (policy.environment === "production" && configuration.provider.mode === "mock")
      ) {
        return { ok: false, reason: "evidence_denied" };
      }
      return persist({
        ...current,
        status: "PENDING",
        configuration,
        scopes,
        attemptId,
        attemptExpiresAt,
      });
    }
    case "verify":
    case "reject": {
      if (current.status !== "PENDING") break;
      if (current.attemptId !== command.attemptId) return { ok: false, reason: "attempt_mismatch" };
      if (now >= current.attemptExpiresAt) return { ok: false, reason: "attempt_expired" };
      if (command.action === "reject") {
        return persist({ ...current, status: "REJECTED", reason: "provider_rejected" });
      }
      const next = {
        ...current,
        status: "VERIFIED" as const,
        verifiedAt: now,
        updatedAt: now,
        evidenceRef: command.evidenceRef,
        expiresAt: command.expiresAt,
      };
      if (
        !evaluateConsentAuthority(next, {
          familyId: next.familyId,
          childProfileId: next.childProfileId,
          policy,
          now,
          requiredScopes: next.scopes,
        }).allowed
      ) {
        return { ok: false, reason: "evidence_denied" };
      }
      return persist(next);
    }
    case "expire":
      if (current.status === "PENDING" && now >= current.attemptExpiresAt) {
        return persist({ ...current, status: "REJECTED", reason: "attempt_expired" });
      }
      if (current.status === "VERIFIED" && current.expiresAt !== null && now >= current.expiresAt) {
        return persist({ ...current, status: "EXPIRED" });
      }
      break;
    case "supersede": {
      if (current.status !== "VERIFIED") break;
      const { scopeChange } = command;
      if (scopeChange) {
        const replacement = scopeChange.scopes;
        if (
          (current.expiresAt !== null && now >= current.expiresAt) ||
          !replacement.every((scope) => policy.allowedScopes.includes(scope)) ||
          (replacement.length === current.scopes.length &&
            replacement.every((scope) => current.scopes.includes(scope)))
        )
          break;
        return persist({ ...current, status: "SUPERSEDED" });
      }
      if (
        !configurationMatches(current.configuration, policy) ||
        !current.scopes.every((scope) => policy.allowedScopes.includes(scope))
      ) {
        return persist({ ...current, status: "SUPERSEDED" });
      }
      break;
    }
    case "withdraw":
      if (current.status !== "VERIFIED") break;
      if (current.guardianAdultId !== command.guardianAdultId)
        return { ok: false, reason: "guardian_mismatch" };
      return persist({ ...current, status: "REVOKED", withdrawnAt: now });
  }
  return { ok: false, reason: "invalid_transition" };
}

/** Allocating and linking the new record is a separate atomic insert. */
export function validateConsentGrantSuccessor(previous: unknown, successor: unknown): boolean {
  const prior = consentGrantSchema.safeParse(previous);
  const next = consentGrantSchema.safeParse(successor);
  if (!prior.success || !next.success) return false;
  const { status } = prior.data;
  return (
    (status === "REJECTED" ||
      status === "EXPIRED" ||
      status === "REVOKED" ||
      status === "SUPERSEDED") &&
    next.data.status === "NOT_STARTED" &&
    next.data.version === 1 &&
    next.data.grantId !== prior.data.grantId &&
    next.data.previousGrantId === prior.data.grantId &&
    next.data.familyId === prior.data.familyId &&
    next.data.childProfileId === prior.data.childProfileId &&
    next.data.updatedAt >= prior.data.updatedAt
  );
}
