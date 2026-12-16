import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_SESSION, GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
} from "./fixtures/invitationDb";
import {
  baseCreate,
  callCommand,
  calls,
  devices,
  lobby,
  pendingDeletion,
  RECORDING_NOTICE_VERSION,
  RECORDING_REQUEST_IDS,
  request,
  setupRecordingTest,
  verificationArgs,
  type CallResult,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
type TestContext = Parameters<Fixture["invoke"]>[1];
type RecordingCommand = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
};
type AcceptArgs = RecordingCommand & { noticeVersion: string };
type HandoffArgs = RecordingCommand & { callerConfirmed: boolean };
type RecordingResult = {
  callId: string;
  chapterId: string;
  recording: "ACCEPTED" | "REFUSED" | "HANDOFF_CONFIRMED";
  version: number;
  authorityRevision: number;
  noticeVersion: string;
  acceptances: { remote: string; nearby: string };
  acceptance?: { adultId: string; status: string; version: number };
  handoff?: { handoffId: string; committedAt: number; consentGrantVersion: number };
};
type RecordingHandler<Args> = {
  _handler: (ctx: TestContext, args: Args) => Promise<RecordingResult>;
  exportArgs?: () => string;
  isInternal?: boolean;
  isPublic?: boolean;
};

const recording = await vi.importActual<{
  accept: RecordingHandler<AcceptArgs>;
  refuse: RecordingHandler<AcceptArgs>;
  confirmHandoff: RecordingHandler<HandoffArgs>;
}>("../../../convex/recordingOps");

const error = (code: string) => ({ data: { code } });

let fixture: Fixture;
let db: Fixture["db"];
let invoke: Fixture["invoke"];
let phoneId: string;
let tabletId: string;
let callerDeviceId: string;

function freshRecipient(claims: Record<string, unknown> = {}) {
  return db.asAdult(GUARDIAN_ID, {
    issuer: "https://synthetic.example",
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
    ...claims,
  });
}

function unverifiedRecipient() {
  return db.asAdult(GUARDIAN_ID, { issuer: "https://synthetic.example", sid: PHONE_SESSION });
}

async function verify(call: CallResult) {
  const verified = await invoke(lobby.verify, freshRecipient(), verificationArgs(call));
  return { ...call, ...verified };
}

async function verifiedCall(createRequestId = baseCreate.requestId) {
  return verify(await fixture.join(await fixture.claim(createRequestId)));
}

function acceptArgs(
  call: CallResult,
  requestId: string = RECORDING_REQUEST_IDS.remoteAccept,
  overrides: Partial<AcceptArgs> = {},
): AcceptArgs {
  return {
    callId: call.callId,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
    requestId,
    noticeVersion: RECORDING_NOTICE_VERSION,
    ...overrides,
  };
}

function handoffArgs(
  call: CallResult,
  requestId: string = RECORDING_REQUEST_IDS.handoff,
  overrides: Partial<HandoffArgs> = {},
): HandoffArgs {
  return {
    callId: call.callId,
    expectedCallVersion: call.version,
    expectedAuthorityRevision: call.authorityRevision,
    requestId,
    callerConfirmed: true,
    ...overrides,
  };
}

async function acceptBoth(call: CallResult) {
  const remote = await invoke(
    recording.accept,
    db.caller,
    acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept),
  );
  const nearby = await invoke(
    recording.accept,
    freshRecipient(),
    acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept),
  );
  return { remote, nearby };
}

beforeEach(async () => {
  fixture = await setupRecordingTest();
  ({ db, invoke, callerDeviceId, phoneId, tabletId } = fixture);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("recording acceptance persistence", () => {
  it("exposes no caller-selected adult, device or transport arguments", () => {
    expect(Object.keys(recording).sort()).toEqual(["accept", "confirmHandoff", "refuse"]);
    const publicArgs = (handler: { exportArgs?: () => string }) =>
      Object.keys((JSON.parse(handler.exportArgs!()) as { value: object }).value).sort();
    expect(publicArgs(recording.accept)).toEqual([
      "callId",
      "expectedAuthorityRevision",
      "expectedCallVersion",
      "noticeVersion",
      "requestId",
    ]);
    expect(publicArgs(recording.refuse)).toEqual([
      "callId",
      "expectedAuthorityRevision",
      "expectedCallVersion",
      "noticeVersion",
      "requestId",
    ]);
    expect(publicArgs(recording.confirmHandoff)).toEqual([
      "callId",
      "callerConfirmed",
      "expectedAuthorityRevision",
      "expectedCallVersion",
      "recentAuthProof",
      "requestId",
    ]);
    expect(JSON.parse(recording.confirmHandoff.exportArgs!()).value.recentAuthProof).toMatchObject({
      optional: true,
    });
  });

  it.each(["remote-first", "nearby-first"])(
    "commits both acceptances and one handoff in %s order",
    async (order) => {
      const call = await fixture.join(await fixture.claim());
      let remote: RecordingResult;
      let nearby: RecordingResult;
      if (order === "remote-first") {
        remote = await invoke(
          recording.accept,
          db.caller,
          acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept),
        );
        expect(remote).toMatchObject({
          recording: "ACCEPTED",
          version: 7,
          authorityRevision: 2,
          acceptances: { remote: "ACCEPTED", nearby: "PENDING" },
        });
        nearby = await invoke(
          recording.accept,
          freshRecipient(),
          acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept),
        );
        expect(nearby.acceptances).toEqual({ remote: "ACCEPTED", nearby: "ACCEPTED" });
      } else {
        nearby = await invoke(
          recording.accept,
          freshRecipient(),
          acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept),
        );
        expect(nearby).toMatchObject({
          recording: "ACCEPTED",
          acceptances: { remote: "PENDING", nearby: "ACCEPTED" },
        });
        remote = await invoke(
          recording.accept,
          db.caller,
          acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept),
        );
        expect(remote.acceptances).toEqual({ remote: "ACCEPTED", nearby: "ACCEPTED" });
      }

      const verified = await verify(call);
      const handoff = await invoke(
        recording.confirmHandoff,
        freshRecipient(),
        handoffArgs(verified),
      );
      expect(handoff).toMatchObject({
        recording: "HANDOFF_CONFIRMED",
        version: 9,
        authorityRevision: 3,
        noticeVersion: RECORDING_NOTICE_VERSION,
        acceptances: { remote: "ACCEPTED", nearby: "ACCEPTED" },
        handoff: { consentGrantVersion: 2 },
      });
      expect(handoff).not.toHaveProperty("token");
      expect(handoff).not.toHaveProperty("childParticipantId");

      expect(db.tables.recordingAcceptances).toHaveLength(2);
      expect(db.tables.recordingAcceptances).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            callId: call.callId,
            chapterId: call.chapterId,
            adultId: OWNER_ID,
            deviceId: callerDeviceId,
            role: "remote",
            status: "ACCEPTED",
            version: 1,
            noticeVersion: RECORDING_NOTICE_VERSION,
            authorityRevision: 2,
            acceptedAt: ISSUED_AT,
          }),
          expect.objectContaining({
            adultId: GUARDIAN_ID,
            deviceId: phoneId,
            role: "nearby",
            status: "ACCEPTED",
          }),
        ]),
      );
      expect(db.tables.recordingHandoffs).toEqual([
        expect.objectContaining({
          callId: call.callId,
          chapterId: call.chapterId,
          familyId: FAMILY_ID,
          profileId: PROFILE_ID,
          remoteAdultId: OWNER_ID,
          nearbyAdultId: GUARDIAN_ID,
          supervisorDeviceId: phoneId,
          consentGrantId: GRANT_ID,
          consentGrantVersion: 2,
          noticeVersion: RECORDING_NOTICE_VERSION,
          authorityRevision: 2,
          callerConfirmed: true,
          lobbyVerificationVersion: 8,
          status: "COMMITTED",
          version: 1,
          committedAt: ISSUED_AT,
        }),
      ]);
      expect(db.tables.callSessions[0]).toMatchObject({
        status: "HANDOFF_CONFIRMED",
        open: true,
        version: 9,
        authorityRevision: 3,
      });
      // Handoff authority only; recording has not started and the chapter stays a draft.
      expect(db.tables.chapters[0]).toMatchObject({ status: "DRAFT", version: 1 });
      expect(db.tables.presence ?? []).toHaveLength(0);
      expect(
        db.tables.auditLogs.filter((row) => String(row.action).startsWith("recording.")),
      ).toHaveLength(3);
      expect(db.tables.recordingCommandReceipts).toHaveLength(3);
      expect(db.storedJson()).not.toContain(CALLER_SESSION);
      expect(db.storedJson()).not.toContain(PHONE_SESSION);
      expect(db.storedJson()).not.toContain(TABLET_SESSION);
    },
  );

  it("requires an answered call, an open draft chapter and a sandbox environment", async () => {
    const created = await invoke(calls.create, db.caller, baseCreate);
    const notifying = await invoke(
      calls.beginNotification,
      db.asAdult(null),
      callCommand(created, 2),
    );
    const intent = db.tables.callNotificationIntents.find((row) => row.callId === notifying.callId);
    expect(intent).toBeDefined();
    const ringing = await invoke(calls.recordDelivery, db.asAdult(null), {
      ...callCommand(notifying, 3),
      intentId: String(intent!._id),
      deviceIds: [phoneId],
    });
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(ringing, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toMatchObject(error("recording_closed"));

    vi.setSystemTime(ringing.expiresAt);
    const expired = await invoke(calls.expire, db.asAdult(null), callCommand(ringing, 5));
    expect(expired.status).toBe("MISSED");
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(ringing, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toMatchObject(error("recording_closed"));

    const call = await verifiedCall(request(7));
    await db.db.patch(call.chapterId, { status: "CANCELLED" });
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toMatchObject(error("recording_closed"));
    expect(db.tables.recordingAcceptances).toHaveLength(0);

    vi.stubEnv("APP_ENV", "production");
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toMatchObject(error("recording_unavailable"));
    expect(db.tables.recordingAcceptances).toHaveLength(0);
  });

  it("rejects a legacy session ID and an unrelated adult without writes", async () => {
    const call = await verifiedCall();
    await expect(
      invoke(recording.accept, db.caller, {
        ...acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept),
        callId: "legacy-session",
      }),
    ).rejects.toMatchObject(error("recording_unavailable"));

    const other = db.asAdult(OTHER_ID, { issuer: "https://synthetic.example", sid: "sess_Other" });
    await invoke(devices.register, other, { environment: "test", platform: "ios" });
    await expect(
      invoke(recording.accept, other, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toMatchObject(error("recording_access_denied"));
    expect(db.tables.recordingAcceptances).toHaveLength(0);
  });

  it("rechecks both adults' current access before recording acceptance", async () => {
    const call = await verifiedCall();
    await db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" });
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toMatchObject(error("recording_access_denied"));
    expect(db.tables.recordingAcceptances).toHaveLength(0);
    expect(db.tables.recordingCommandReceipts).toHaveLength(0);
  });

  it("binds acceptance and handoff to the participant's exact claimed device", async () => {
    const call = await verifiedCall();
    const tablet = db.bind(GUARDIAN_ID, TABLET_SESSION);
    await expect(
      invoke(recording.accept, tablet, acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept)),
    ).rejects.toMatchObject(error("recording_device_unavailable"));
    await expect(
      invoke(recording.confirmHandoff, db.caller, handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_handoff_actor_invalid"));
    await invoke(
      recording.accept,
      freshRecipient(),
      acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept),
    );
    await invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept));
    await expect(invoke(recording.confirmHandoff, tablet, handoffArgs(call))).rejects.toMatchObject(
      error("recording_device_unavailable"),
    );
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("replays one acceptance receipt and rejects stale or conflicting commands", async () => {
    const call = await verifiedCall();
    const args = acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept);
    const first = await invoke(recording.accept, db.caller, args);
    expect(await invoke(recording.accept, db.caller, args)).toEqual(first);
    expect(db.tables.recordingAcceptances).toHaveLength(1);
    expect(db.tables.recordingCommandReceipts).toHaveLength(1);
    expect(db.tables.auditLogs.filter((row) => row.action === "recording.accept")).toHaveLength(1);

    await expect(
      invoke(recording.accept, db.caller, { ...args, noticeVersion: "old-recording-notice" }),
    ).rejects.toMatchObject(error("recording_request_conflict"));
    await expect(
      invoke(recording.accept, db.caller, { ...args, expectedCallVersion: call.version - 1 }),
    ).rejects.toMatchObject(error("recording_request_conflict"));
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept)),
    ).rejects.toMatchObject(error("recording_already_accepted"));
    await expect(
      invoke(
        recording.accept,
        db.caller,
        acceptArgs(call, RECORDING_REQUEST_IDS.handoff, {
          expectedCallVersion: call.version - 1,
        }),
      ),
    ).rejects.toMatchObject(error("recording_version_conflict"));
    await expect(
      invoke(
        recording.accept,
        db.caller,
        acceptArgs(call, RECORDING_REQUEST_IDS.handoff, {
          expectedAuthorityRevision: call.authorityRevision - 1,
        }),
      ),
    ).rejects.toMatchObject(error("recording_authority_changed"));
    await expect(
      invoke(
        recording.accept,
        db.caller,
        acceptArgs(call, RECORDING_REQUEST_IDS.handoff, {
          noticeVersion: "old-recording-notice",
        }),
      ),
    ).rejects.toMatchObject(error("recording_notice_stale"));
    expect(db.tables.recordingAcceptances).toHaveLength(1);
  });

  it("accepts both adults concurrently with one row per adult", async () => {
    const call = await verifiedCall();
    const [remote, nearby] = await Promise.allSettled([
      invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept)),
      invoke(
        recording.accept,
        freshRecipient(),
        acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept),
      ),
    ]);
    expect(remote.status).toBe("fulfilled");
    expect(nearby.status).toBe("fulfilled");
    expect(db.tables.recordingAcceptances).toHaveLength(2);
    expect(db.tables.recordingCommandReceipts).toHaveLength(2);
    expect(db.tables.auditLogs.filter((row) => row.action === "recording.accept")).toHaveLength(2);
  });
});

describe("recording refusal", () => {
  it("closes the call and draft chapter once and replays its receipt", async () => {
    const call = await verifiedCall();
    await invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept));
    const args = acceptArgs(call, RECORDING_REQUEST_IDS.nearbyRefuse);
    const refused = await invoke(recording.refuse, freshRecipient(), args);
    expect(refused).toMatchObject({
      recording: "REFUSED",
      version: 9,
      authorityRevision: 3,
      acceptances: { remote: "ACCEPTED", nearby: "REFUSED" },
    });
    expect(await invoke(recording.refuse, freshRecipient(), args)).toEqual(refused);

    expect(db.tables.callSessions[0]).toMatchObject({
      status: "CANCELLED",
      open: false,
      version: 9,
      authorityRevision: 3,
    });
    expect(db.tables.chapters[0]).toMatchObject({ status: "CANCELLED", version: 2 });
    expect(db.tables.callNotificationIntents[0]).toMatchObject({
      status: "CLOSED",
      deliveredDeviceIds: [],
    });
    expect(db.tables.recordingAcceptances.map((row) => row.status)).toEqual([
      "ACCEPTED",
      "REFUSED",
    ]);
    expect(db.tables.auditLogs.filter((row) => row.action === "recording.refuse")).toHaveLength(1);
    expect(db.tables.recordingCommandReceipts).toHaveLength(2);

    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_closed"));
    expect(db.tables.recordingHandoffs).toHaveLength(0);
    await expect(
      invoke(recording.accept, freshRecipient(), acceptArgs(call, RECORDING_REQUEST_IDS.handoff)),
    ).rejects.toMatchObject(error("recording_closed"));
  });

  it("lets the remote adult refuse after the supervisor accepted", async () => {
    const call = await verifiedCall();
    await invoke(
      recording.accept,
      freshRecipient(),
      acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept),
    );
    const refused = await invoke(
      recording.refuse,
      db.caller,
      acceptArgs(call, RECORDING_REQUEST_IDS.remoteRefuse),
    );
    expect(refused).toMatchObject({
      recording: "REFUSED",
      version: 9,
      authorityRevision: 3,
      acceptances: { remote: "REFUSED", nearby: "ACCEPTED" },
    });
    expect(db.tables.callSessions[0]).toMatchObject({ status: "CANCELLED", open: false });
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("rejects refusal from the wrong device and after handoff", async () => {
    const call = await verifiedCall();
    const tablet = db.bind(GUARDIAN_ID, TABLET_SESSION);
    await expect(
      invoke(recording.refuse, tablet, acceptArgs(call, RECORDING_REQUEST_IDS.nearbyRefuse)),
    ).rejects.toMatchObject(error("recording_device_unavailable"));

    await acceptBoth(call);
    await invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call));
    await expect(
      invoke(
        recording.refuse,
        freshRecipient(),
        acceptArgs(call, RECORDING_REQUEST_IDS.nearbyRefuse),
      ),
    ).rejects.toMatchObject(error("recording_closed"));
  });
});

describe("handoff authority", () => {
  it("requires both current acceptances and trusted recent local authentication", async () => {
    const call = await verifiedCall();
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_acceptance_required"));
    await invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept));
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_acceptance_required"));

    await invoke(
      recording.accept,
      freshRecipient(),
      acceptArgs(call, RECORDING_REQUEST_IDS.nearbyAccept),
    );
    await expect(
      invoke(recording.confirmHandoff, unverifiedRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recent_authentication_required"));
    await expect(
      invoke(
        recording.confirmHandoff,
        freshRecipient({ storytime_reauthenticated_at: ISSUED_AT - 300_001 }),
        handoffArgs(call),
      ),
    ).rejects.toMatchObject(error("recent_authentication_required"));
    await expect(
      invoke(
        recording.confirmHandoff,
        freshRecipient({ storytime_reauthenticated_at: ISSUED_AT + 1 }),
        handoffArgs(call),
      ),
    ).rejects.toMatchObject(error("recent_authentication_required"));
    await expect(
      invoke(recording.confirmHandoff, unverifiedRecipient(), {
        ...handoffArgs(call),
        reauthenticatedAt: ISSUED_AT,
      } as HandoffArgs),
    ).rejects.toMatchObject(error("recent_authentication_required"));

    expect(db.tables.recordingHandoffs).toHaveLength(0);
    expect(db.tables.recordingCommandReceipts).toHaveLength(2);
    expect((await db.db.get(call.callId))?.status).toBe("ADULT_VERIFIED");
  });

  it("commits at the exact recent-auth boundary and replays after success", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    const boundary = freshRecipient({ storytime_reauthenticated_at: ISSUED_AT - 300_000 });
    const committed = await invoke(recording.confirmHandoff, boundary, handoffArgs(call));
    expect(committed.recording).toBe("HANDOFF_CONFIRMED");
    expect(await invoke(recording.confirmHandoff, boundary, handoffArgs(call))).toEqual(committed);
    expect(db.tables.recordingHandoffs).toHaveLength(1);
    expect(db.tables.auditLogs.filter((row) => row.action === "recording.handoff")).toHaveLength(1);
    expect(db.tables.recordingCommandReceipts).toHaveLength(3);

    await expect(
      invoke(
        recording.confirmHandoff,
        boundary,
        handoffArgs(call, RECORDING_REQUEST_IDS.handoffRetry),
      ),
    ).rejects.toMatchObject(error("recording_handoff_committed"));
  });

  it("requires the supervisor to confirm the caller and rechecks the caller's access", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    await expect(
      invoke(
        recording.confirmHandoff,
        freshRecipient(),
        handoffArgs(call, RECORDING_REQUEST_IDS.handoff, { callerConfirmed: false }),
      ),
    ).rejects.toMatchObject(error("recording_caller_unverified"));
    expect(db.tables.recordingHandoffs).toHaveLength(0);

    await db.db.patch(callerDeviceId, { status: "revoked" });
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_device_unavailable"));
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("rejects stale handoff versions without writes", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    const before = db.snapshot();
    await expect(
      invoke(
        recording.confirmHandoff,
        freshRecipient(),
        handoffArgs(call, RECORDING_REQUEST_IDS.handoff, {
          expectedAuthorityRevision: call.authorityRevision - 1,
        }),
      ),
    ).rejects.toMatchObject(error("recording_authority_changed"));
    await expect(
      invoke(
        recording.confirmHandoff,
        freshRecipient(),
        handoffArgs(call, RECORDING_REQUEST_IDS.handoff, {
          expectedCallVersion: call.version - 1,
        }),
      ),
    ).rejects.toMatchObject(error("recording_version_conflict"));
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("rejects handoff into a cancelled chapter", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    await db.db.patch(call.chapterId, { status: "CANCELLED" });
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_closed"));
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("denies acceptance and handoff while profile deletion is pending", async () => {
    const call = await verifiedCall();
    db.tables.dataRemovalRequests.push(pendingDeletion());
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toMatchObject(error("recording_deletion_pending"));
    expect(db.tables.recordingAcceptances).toHaveLength(0);
    db.tables.dataRemovalRequests = [];
    await acceptBoth(call);
    db.tables.dataRemovalRequests.push(pendingDeletion());
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_deletion_pending"));
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("rejects handoff after the recording notice rotates", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    vi.stubEnv("STORYTIME_RECORDING_NOTICE_VERSION", "rotated-recording-notice");
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_notice_stale"));
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it.each([
    [
      "consent revoked",
      async () => db.db.patch(GRANT_ID, { status: "REVOKED" }),
      "recording_consent_unavailable",
    ],
    [
      "capture scope removed",
      async () => {
        const grant = db.tables.consentGrants.find((row) => row._id === GRANT_ID)!;
        grant.scopes = ["child_session"];
      },
      "recording_consent_unavailable",
    ],
    [
      "grant rotation",
      async () => db.db.patch(GRANT_ID, { version: 3 }),
      "recording_authority_changed",
    ],
    [
      "consent policy rotates",
      async () => vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "rotated-consent-notice"),
      "recording_consent_unavailable",
    ],
    [
      "nearby membership revoked",
      async () => db.db.patch(GUARDIAN_MEMBERSHIP_ID, { status: "revoked" }),
      "recording_access_denied",
    ],
    [
      "caller device revoked",
      async () => db.db.patch(callerDeviceId, { status: "revoked" }),
      "recording_device_unavailable",
    ],
    [
      "recipient device revoked",
      async () => db.db.patch(phoneId, { status: "revoked" }),
      "recording_device_unavailable",
    ],
  ])("denies handoff when %s", async (_label, mutate, code) => {
    const call = await verifiedCall();
    await acceptBoth(call);
    await mutate();
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error(code));
    expect(db.tables.recordingHandoffs).toHaveLength(0);
    expect(db.tables.auditLogs.filter((row) => row.action === "recording.handoff")).toHaveLength(0);
  });

  it("does not replay a committed handoff after authority is revoked", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    const args = handoffArgs(call);
    await invoke(recording.confirmHandoff, freshRecipient(), args);
    await db.db.patch(GRANT_ID, { status: "REVOKED" });
    await expect(invoke(recording.confirmHandoff, freshRecipient(), args)).rejects.toMatchObject(
      error("recording_consent_unavailable"),
    );
  });

  it("rebinds handoff to the exact chapter and accepted device rows", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    const remoteRow = db.tables.recordingAcceptances.find((row) => row.adultId === OWNER_ID)!;
    await db.db.patch(remoteRow._id, { chapterId: "other-chapter" });
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_acceptance_required"));
    await db.db.patch(remoteRow._id, { chapterId: call.chapterId });
    await db.db.patch(remoteRow._id, { deviceId: tabletId });
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_device_unavailable"));
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("rejects a pre-lobby acceptance even when its original revision matches", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    const remote = db.tables.recordingAcceptances.find((row) => row.adultId === OWNER_ID)!;
    delete remote.lobbyOpenedFromVersion;
    const snapshot = db.snapshot();
    await expect(
      invoke(recording.confirmHandoff, freshRecipient(), handoffArgs(call)),
    ).rejects.toMatchObject(error("recording_acceptance_required"));
    expect(db.snapshot()).toEqual(snapshot);
  });
});

describe("transaction rollback", () => {
  it("rolls back an acceptance when audit persistence fails", async () => {
    const call = await verifiedCall();
    const before = db.snapshot();
    db.failNextAudit();
    await expect(
      invoke(recording.accept, db.caller, acceptArgs(call, RECORDING_REQUEST_IDS.remoteAccept)),
    ).rejects.toThrow("synthetic audit write failure");
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.recordingAcceptances).toHaveLength(0);
    expect(db.tables.recordingCommandReceipts).toHaveLength(0);
  });

  it("rolls back handoff state and receipt so one retry can commit", async () => {
    const call = await verifiedCall();
    await acceptBoth(call);
    const before = db.snapshot();
    const args = handoffArgs(call);
    db.failNextAudit();
    await expect(invoke(recording.confirmHandoff, freshRecipient(), args)).rejects.toThrow(
      "synthetic audit write failure",
    );
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.recordingHandoffs).toHaveLength(0);
    expect((await db.db.get(call.callId))?.status).toBe("ADULT_VERIFIED");

    const committed = await invoke(recording.confirmHandoff, freshRecipient(), args);
    expect(committed.recording).toBe("HANDOFF_CONFIRMED");
    expect(db.tables.recordingHandoffs).toHaveLength(1);
    expect(db.tables.recordingCommandReceipts).toHaveLength(3);
  });
});
