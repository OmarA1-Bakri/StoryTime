import { afterEach, describe, expect, it, vi } from "vitest";
import { PHONE_SESSION } from "../apps/web/tests/fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "../apps/web/tests/fixtures/invitationDb";
import {
  lobby,
  lobbyCommand,
  RECORDING_NOTICE_VERSION,
  RECORDING_REQUEST_IDS,
  setupRecordingTest,
  verificationArgs,
} from "../apps/web/tests/fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { actionGeneric, internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    action: actionGeneric,
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Command = ReturnType<typeof lobbyCommand>;
type Acceptance = Command & { requestId: string; noticeVersion: string };
type Handoff = Command & { requestId: string; callerConfirmed: true };
type RegisteredMutation<Args> = {
  _handler: (ctx: TestContext, args: Args) => Promise<unknown>;
};

const recording = await vi.importActual<{
  accept: RegisteredMutation<Acceptance>;
  refuse: RegisteredMutation<Acceptance>;
  confirmHandoff: RegisteredMutation<Handoff>;
}>("./recordingOps");
const chapterAccess = await vi.importActual<{ probe: RegisteredMutation<Command> }>(
  "./chapterAccess",
);

const cohort = {
  version: 1,
  convexUrl: "https://isolated-fixture-123.convex.cloud",
  issuer: "https://synthetic.example",
  adultIds: [OWNER_ID, GUARDIAN_ID],
  familyId: FAMILY_ID,
  syntheticProfileId: PROFILE_ID,
  expiresAt: ISSUED_AT + 60_000,
};

function configureCohort(changes: Partial<typeof cohort> = {}) {
  const policy = { ...cohort, ...changes };
  vi.stubEnv("CONVEX_CLOUD_URL", policy.convexUrl);
  vi.stubEnv("CONVEX_SITE_URL", "https://isolated-fixture-123.convex.site");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", policy.issuer);
  vi.stubEnv("STORYTIME_ADULT_BETA_COHORT", JSON.stringify(policy));
}

async function connectedLobby() {
  configureCohort();
  const fixture = await setupRecordingTest();
  const { db, invoke } = fixture;
  db.tables.chapterMedia = [];
  const recipient = db.asAdult(GUARDIAN_ID, {
    issuer: cohort.issuer,
    sid: PHONE_SESSION,
    storytime_reauthenticated_at: ISSUED_AT,
  });
  const call = await fixture.join(await fixture.claim());
  expect(call.status).toBe("ADULT_LOBBY");
  const accept = (nearby: boolean) =>
    invoke(recording.accept, nearby ? recipient : db.caller, {
      ...lobbyCommand(call),
      requestId: nearby ? RECORDING_REQUEST_IDS.nearbyAccept : RECORDING_REQUEST_IDS.remoteAccept,
      noticeVersion: RECORDING_NOTICE_VERSION,
    });
  const verify = () => invoke(lobby.verify, recipient, verificationArgs(call));
  const handoff = (command: Command) =>
    invoke(recording.confirmHandoff, recipient, {
      ...command,
      requestId: RECORDING_REQUEST_IDS.handoff,
      callerConfirmed: true,
    });
  return { db, invoke, call, accept, verify, handoff };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("hosted beta recording commits", () => {
  const authorityChanges = [
    ["expiry at the boundary", () => vi.setSystemTime(cohort.expiresAt)],
    ["removal of the other adult", () => configureCohort({ adultIds: [GUARDIAN_ID, OTHER_ID] })],
    ["removal of the acting adult", () => configureCohort({ adultIds: [OWNER_ID, OTHER_ID] })],
    ["a different approved issuer", () => configureCohort({ issuer: "https://different.example" })],
    [
      "a different synthetic profile",
      () => configureCohort({ syntheticProfileId: "other-profile" }),
    ],
  ] as const;

  it.each(authorityChanges)(
    "denies acceptance after %s and preserves the first acceptance",
    async (_change, restrict) => {
      const { accept, db } = await connectedLobby();
      await expect(accept(false)).resolves.toMatchObject({ recording: "ACCEPTED" });
      const saved = structuredClone(db.tables);
      restrict();

      await expect(accept(true)).rejects.toMatchObject({
        data: { code: "recording_access_denied" },
      });
      expect(db.tables).toEqual(saved);
      expect(db.tables.recordingAcceptances).toHaveLength(1);
      expect(db.tables.recordingHandoffs).toHaveLength(0);
      expect(db.tables.chapterMedia).toHaveLength(0);
    },
  );

  it.each(authorityChanges)(
    "denies handoff after %s without creating media authority",
    async (_change, restrict) => {
      const { accept, verify, handoff, db, invoke } = await connectedLobby();
      await accept(false);
      await accept(true);
      const verified = await verify();
      expect(verified.status).toBe("ADULT_VERIFIED");
      const command = lobbyCommand(verified);
      const saved = structuredClone(db.tables);
      restrict();

      await expect(handoff(command)).rejects.toMatchObject({
        data: { code: "recording_access_denied" },
      });
      expect(db.tables).toEqual(saved);
      expect(db.tables.recordingAcceptances).toHaveLength(2);
      expect(db.tables.recordingHandoffs).toHaveLength(0);
      expect(db.tables.chapterMedia).toHaveLength(0);

      // With beta membership restored, the missing handoff still prevents chapter admission.
      vi.setSystemTime(ISSUED_AT);
      configureCohort();
      await expect(invoke(chapterAccess.probe, db.caller, command)).rejects.toMatchObject({
        data: { code: "chapter_access_denied" },
      });
      expect(db.tables).toEqual(saved);
    },
  );

  it("commits both acceptances and recovers the same handoff receipt for the approved cohort", async () => {
    const { accept, verify, handoff, db } = await connectedLobby();
    const remoteAcceptance = await accept(false);
    expect(remoteAcceptance).toMatchObject({ recording: "ACCEPTED" });
    await expect(accept(false)).resolves.toEqual(remoteAcceptance);
    await expect(accept(true)).resolves.toMatchObject({
      acceptances: { remote: "ACCEPTED", nearby: "ACCEPTED" },
    });
    const command = lobbyCommand(await verify());
    const committed = await handoff(command);
    expect(committed).toMatchObject({ recording: "HANDOFF_CONFIRMED" });
    await expect(handoff(command)).resolves.toEqual(committed);
    expect(db.tables.recordingAcceptances).toHaveLength(2);
    expect(db.tables.recordingHandoffs).toHaveLength(1);
    expect(db.tables.callSessions).toMatchObject([{ status: "HANDOFF_CONFIRMED" }]);
  });

  it("denies retries of positive commands after expiry without changing their saved records", async () => {
    const { accept, verify, handoff, db } = await connectedLobby();
    await accept(false);
    await accept(true);
    const accepted = structuredClone(db.tables);
    vi.setSystemTime(cohort.expiresAt);
    await expect(accept(true)).rejects.toMatchObject({
      data: { code: "recording_access_denied" },
    });
    expect(db.tables).toEqual(accepted);

    vi.setSystemTime(ISSUED_AT);
    const command = lobbyCommand(await verify());
    await handoff(command);
    const committed = structuredClone(db.tables);
    vi.setSystemTime(cohort.expiresAt);
    await expect(handoff(command)).rejects.toMatchObject({
      data: { code: "recording_access_denied" },
    });
    expect(db.tables).toEqual(committed);
  });

  it("allows refusal after expiry", async () => {
    const { call, db, invoke } = await connectedLobby();
    vi.setSystemTime(cohort.expiresAt);
    await expect(
      invoke(recording.refuse, db.caller, {
        ...lobbyCommand(call),
        requestId: RECORDING_REQUEST_IDS.remoteRefuse,
        noticeVersion: RECORDING_NOTICE_VERSION,
      }),
    ).resolves.toMatchObject({ recording: "REFUSED" });
    expect(db.tables.recordingHandoffs).toHaveLength(0);
  });
});
