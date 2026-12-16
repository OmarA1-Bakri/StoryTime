import { BETA_VAULT_LIMIT_BYTES } from "@storytime/validators/src/chapterVault";
import { getFunctionName, type FunctionReference } from "convex/server";
import { createConsentFixture } from "./consentDb";
import {
  FAMILY_ID,
  GUARDIAN_ASSIGNMENT_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  assignment,
} from "./invitationDb";

export const LEGACY_SESSION_ID = "legacy-session";
export const GRANT_ID = "verified-grant";
export const CALLER_SESSION = "sess_Caller";
export const PHONE_SESSION = "sess_Phone";
export const TABLET_SESSION = "sess_Tablet";

export function createCallFixture() {
  const grant = {
    _id: GRANT_ID,
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    guardianAdultId: OWNER_ID,
    schemaVersion: 1,
    version: 2,
    status: "VERIFIED",
    environment: "test",
    configuration: {
      noticeVersion: "notice-call",
      termsVersion: "terms-call",
      jurisdictionConfigVersion: JSON.stringify(["local", 1]),
      scopeVersion: JSON.stringify(["test", 1, "privacy-call"]),
      provider: { mode: "mock", providerId: "mock", method: "mock" },
    },
    scopes: ["child_session"],
    attemptId: "synthetic-call-attempt",
    attemptExpiresAt: ISSUED_AT + 900_000,
    evidenceRef: "synthetic-private-evidence",
    verifiedAt: ISSUED_AT,
    expiresAt: ISSUED_AT + 120_000,
    updatedAt: ISSUED_AT,
  };
  const fixture = createConsentFixture({
    consentGrants: [grant, { ...grant, _id: "second-grant", profileId: SECOND_PROFILE_ID }],
    familyProfileAssignments: [
      assignment({ id: GUARDIAN_ASSIGNMENT_ID, memberId: GUARDIAN_MEMBERSHIP_ID }),
      assignment({
        id: "second-assignment",
        profileId: SECOND_PROFILE_ID,
        memberId: GUARDIAN_MEMBERSHIP_ID,
      }),
    ],
    trustedDevices: [],
    entitlements: [
      {
        _id: "entitlement-owner",
        userId: OWNER_ID,
        active: true,
        remainingAdventureCredits: 1,
        storageLimitBytes: BETA_VAULT_LIMIT_BYTES,
      },
    ],
    callSessions: [],
    chapters: [],
    chapterReplayPublications: [],
    callNotificationIntents: [],
    callCreateReceipts: [],
    callCommandReceipts: [],
    scheduledCallJobs: [],
    sessions: [{ _id: LEGACY_SESSION_ID, status: "waiting", profileId: PROFILE_ID }],
  });
  const scheduler = {
    runAt: (
      timestamp: number,
      reference: FunctionReference<"mutation">,
      args: { callId: string },
    ) =>
      fixture.db.insert("scheduledCallJobs", {
        timestamp,
        functionName: getFunctionName(reference),
        args,
      }),
  };
  const baseQuery = fixture.db.query;
  fixture.db.query = (table) => {
    const query = baseQuery(table);
    if (table !== "callSessions") return query;
    // Convex orders an index by its fields and then by `_creationTime`. The shared fixture sorts
    // only by the filtered fields, so mirror the creation-time tiebreak that newest-first terminal
    // reads depend on.
    return {
      ...query,
      withIndex(index, build) {
        const indexed = query.withIndex(index, build);
        const ordered = (direction: "asc" | "desc") => {
          const rows = indexed.order(direction);
          const orderedRows = async () => {
            const collected = await rows.collect();
            return [...collected].sort((left, right) =>
              direction === "desc"
                ? Number(right._creationTime ?? 0) - Number(left._creationTime ?? 0)
                : Number(left._creationTime ?? 0) - Number(right._creationTime ?? 0),
            );
          };
          return {
            ...rows,
            collect: orderedRows,
            take: async (limit: number) => (await orderedRows()).slice(0, limit),
            first: async () => (await orderedRows())[0] ?? null,
          } satisfies typeof rows;
        };
        return { ...indexed, order: ordered };
      },
    };
  };
  const asAdult = (...[adultId, claims]: Parameters<typeof fixture.asAdult>) => ({
    ...fixture.asAdult(adultId, claims),
    scheduler,
  });
  const bind = (adultId: string, sid: string) =>
    asAdult(adultId, { issuer: "https://synthetic.example", sid });
  return {
    ...fixture,
    asAdult,
    bind,
    caller: bind(OWNER_ID, CALLER_SESSION),
    recipient: bind(GUARDIAN_ID, PHONE_SESSION),
  };
}
