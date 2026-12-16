import { describe, expect, it } from "vitest";
import {
  decideRecordingAcceptance,
  evaluateChildMediaAuthority,
  evaluateRecordingAuthority,
  evaluateRecordingHandoffAuthority,
  type RecordingAcceptance,
  type RecordingAcceptanceCommand,
  type RecordingAuthorityInput,
  type RecordingChapterContext,
} from "./recordingAcceptance";

const binding = {
  familyId: "family-1",
  childProfileId: "child-1",
  chapterId: "chapter-1",
  callId: "call-1",
  noticeVersion: "recording-1",
  authorityRevision: 1,
};
const participants = { remoteAdultId: "remote-1", nearbyAdultId: "nearby-1" };
const chapter = {
  ...binding,
  ...participants,
  state: "ADULT_LOBBY",
  accessCurrent: true,
  deletionRequested: false,
} as const satisfies RecordingChapterContext;
const remote = {
  ...binding,
  schemaVersion: 1,
  adultId: "remote-1",
  acceptedAt: 20,
  status: "ACCEPTED",
  version: 1,
} as const satisfies RecordingAcceptance;
const nearby = {
  ...remote,
  adultId: "nearby-1",
  acceptedAt: 21,
} as const satisfies RecordingAcceptance;
const configuration = {
  noticeVersion: "consent-1",
  termsVersion: "terms-1",
  jurisdictionConfigVersion: "jurisdiction-1",
  scopeVersion: "scope-1",
  provider: { mode: "live" as const, providerId: "provider-1", method: "method-1" },
};
const allowedScopes = ["child_session", "chapter_capture"] as const;
const grant = {
  familyId: binding.familyId,
  childProfileId: binding.childProfileId,
  schemaVersion: 1,
  grantId: "grant-1",
  guardianAdultId: "nearby-1",
  version: 3,
  updatedAt: 18,
  attemptId: "attempt-1",
  attemptExpiresAt: 40,
  configuration,
  scopes: [...allowedScopes],
  status: "VERIFIED",
  evidenceRef: "evidence-1",
  verifiedAt: 18,
  expiresAt: 100,
};
const live = {
  chapter: { ...chapter, state: "ACTIVE" },
  now: 30,
  consentPolicy: { ...configuration, environment: "production", allowedScopes: [...allowedScopes] },
  consentGrant: grant,
  acceptances: [remote, nearby],
  handoff: {
    ...binding,
    ...participants,
    grantId: "grant-1",
    grantVersion: 3,
    committedAt: 25,
    supervisorParticipantId: "supervisor-1",
  },
  transport: {
    binding,
    supervisorParticipantId: "supervisor-1",
    supervisorDepartedAt: 26,
    childParticipantId: "child-mode-1",
    childJoinedAt: 27,
  },
} satisfies RecordingAuthorityInput;

const accept = {
  action: "accept",
  commandVersion: 1,
  adultId: "remote-1",
  authenticatedAdultId: "remote-1",
  binding,
  expectedVersion: 0,
  requestId: "req-1",
  requestPreviouslyApplied: false,
  now: 20,
} as const satisfies RecordingAcceptanceCommand;
const invalidate = {
  action: "invalidate",
  commandVersion: 1,
  adultId: "remote-1",
  binding,
  expectedVersion: 1,
  requestId: "req-2",
  requestPreviouslyApplied: false,
  now: 29,
} as const satisfies RecordingAcceptanceCommand;

describe("recording notice acceptance", () => {
  it("commits a scoped acceptance and blocks duplicate and concurrent requests", () => {
    expect(decideRecordingAcceptance(null, chapter, accept)).toEqual({
      ok: true,
      acceptance: remote,
      requestId: "req-1",
      authorityLost: false,
    });
    expect(
      decideRecordingAcceptance(remote, chapter, { ...accept, requestPreviouslyApplied: true }),
    ).toMatchObject({ reason: "duplicate" });
    expect(
      decideRecordingAcceptance(remote, chapter, { ...accept, requestId: "other-request" }),
    ).toMatchObject({ reason: "stale" });
  });

  it.each([
    [{ binding: { ...binding, noticeVersion: "old" } }, "stale"],
    [{ binding: { ...binding, authorityRevision: 2 } }, "stale"],
    [{ binding: { ...binding, chapterId: "other" } }, "stale"],
    [{ authenticatedAdultId: "nearby-1" }, "adult_mismatch"],
    [{ adultId: "outsider", authenticatedAdultId: "outsider" }, "adult_mismatch"],
    [{ expectedVersion: 1 }, "invalid_input"],
  ])("denies invalid acceptance commands %#", (overrides, reason) => {
    expect(decideRecordingAcceptance(null, chapter, { ...accept, ...overrides })).toMatchObject({
      reason,
    });
  });

  it.each([
    { state: "HANDOFF_CONFIRMED" },
    { state: "ENDING" },
    { accessCurrent: false },
    { deletionRequested: true },
  ])("closes acceptance when chapter context changes %#", (overrides) => {
    expect(decideRecordingAcceptance(null, { ...chapter, ...overrides }, accept)).toMatchObject({
      reason: "acceptance_closed",
    });
  });

  it("invalidates once and leaves the row terminal", () => {
    expect(
      decideRecordingAcceptance(remote, live.chapter, { ...invalidate, now: 19 }),
    ).toMatchObject({ reason: "stale" });
    const decision = decideRecordingAcceptance(remote, live.chapter, invalidate);
    const invalidated = { ...remote, status: "INVALIDATED", version: 2, invalidatedAt: 29 };
    expect(decision).toEqual({
      ok: true,
      acceptance: invalidated,
      requestId: "req-2",
      authorityLost: true,
    });
    expect(decideRecordingAcceptance(invalidated, live.chapter, invalidate)).toMatchObject({
      reason: "stale",
    });
    expect(decideRecordingAcceptance(invalidated, chapter, accept)).toMatchObject({
      reason: "stale",
    });
    expect(
      evaluateRecordingAuthority({ ...live, acceptances: [invalidated, nearby] }),
    ).toMatchObject({ reason: "acceptance_required" });
  });
});

describe("recording authority", () => {
  it("authorizes handoff, child grants, and capture at their respective boundaries", () => {
    const adultVerified = { ...live, chapter: { ...chapter, state: "ADULT_VERIFIED" } };
    expect(evaluateRecordingHandoffAuthority(adultVerified)).toMatchObject({
      allowed: true,
      grantId: "grant-1",
      grantVersion: 3,
    });
    expect(evaluateChildMediaAuthority(adultVerified)).toMatchObject({ reason: "chapter_closed" });
    const handedOff = {
      ...live,
      chapter: { ...chapter, state: "HANDOFF_CONFIRMED" },
      transport: { ...live.transport, childJoinedAt: undefined },
    };
    expect(evaluateChildMediaAuthority(handedOff)).toMatchObject({
      allowed: true,
      childParticipantId: "child-mode-1",
    });
    expect(evaluateRecordingAuthority(handedOff)).toMatchObject({ reason: "chapter_closed" });
    expect(evaluateRecordingAuthority(live)).toEqual({
      allowed: true,
      grantId: "grant-1",
      grantVersion: 3,
      childParticipantId: "child-mode-1",
    });
    expect(
      evaluateRecordingAuthority({ ...live, chapter: { ...live.chapter, state: "RECONNECTING" } }),
    ).toMatchObject({ allowed: true });
  });

  it.each([
    [{ acceptances: [remote] }, "invalid_input"],
    [{ acceptances: [remote, remote] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, adultId: "outsider" }] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, familyId: "other" }] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, childProfileId: "other" }] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, chapterId: "other" }] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, callId: "other" }] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, noticeVersion: "old" }] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, authorityRevision: 2 }] }, "acceptance_required"],
    [{ acceptances: [remote, { ...nearby, acceptedAt: 26 }] }, "acceptance_required"],
    [{ consentGrant: null }, "consent_required"],
    [{ consentGrant: { ...grant, scopes: ["child_session"] } }, "consent_required"],
    [{ consentGrant: { ...grant, status: "REVOKED", withdrawnAt: 28 } }, "consent_required"],
    [{ now: 100 }, "consent_required"],
    [{ handoff: null }, "invalid_input"],
    [{ handoff: { ...live.handoff, nearbyAdultId: "other" } }, "handoff_required"],
    [{ handoff: { ...live.handoff, grantVersion: 2 } }, "handoff_required"],
    [{ consentGrant: { ...grant, verifiedAt: 26, updatedAt: 26 } }, "handoff_required"],
    [
      { transport: { ...live.transport, childParticipantId: "supervisor-1" } },
      "supervisor_departure_required",
    ],
    [
      { transport: { ...live.transport, binding: { ...binding, callId: "other" } } },
      "supervisor_departure_required",
    ],
    [
      { transport: { ...live.transport, supervisorDepartedAt: 24 } },
      "supervisor_departure_required",
    ],
    [{ transport: { ...live.transport, childJoinedAt: undefined } }, "child_join_required"],
    [{ transport: { ...live.transport, childJoinedAt: 25 } }, "child_join_required"],
    [{ chapter: { ...live.chapter, state: "ADULT_LOBBY" } }, "chapter_closed"],
    [{ chapter: { ...live.chapter, state: "ENDED" } }, "chapter_closed"],
    [{ chapter: { ...live.chapter, accessCurrent: false } }, "chapter_closed"],
    [{ chapter: { ...live.chapter, deletionRequested: true } }, "chapter_closed"],
  ])("denies stale or unauthorized capture %#", (overrides, reason) => {
    expect(evaluateRecordingAuthority({ ...live, ...overrides })).toEqual({
      allowed: false,
      reason,
    });
  });
});
