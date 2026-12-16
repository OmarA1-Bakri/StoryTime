import { readFileSync } from "node:fs";
import {
  issueRecentAuthProof,
  recentAuthPayloadSchema,
  verifyRecentAuthProof,
} from "@storytime/validators/src/recentAuth";
import { ConvexError } from "convex/values";
import * as React from "react";
import { describe, expect, it, vi, type Mock } from "vitest";
import {
  AdultReverificationProvider,
  type RunWithProof,
} from "../components/profile/AdultReverification";
import {
  AdultReverificationError,
  activationStatusArgs,
  buildReverificationRequest,
  createAdultReverificationFlow,
  isAmbiguousActivationError,
  normalizeReverificationApiBaseUrl,
  readReverificationApiBaseUrl,
  recoverCommittedActivation,
  requestRecentAuthProof,
  reverificationFailureMessage,
  type ActivateFirstPayload,
  type ActivationStatusArgs,
  type ClerkSessionVerification,
  type IssuerResult,
  type ReverificationClerkSession,
  type ReverificationCommand,
  type ReverificationContext,
  type ReverificationFailureCode,
  type ReverificationFetch,
} from "./adultReverification";
import type { Consent, FamilyId, ProfileId } from "./profileSetup";

const provider = vi.hoisted(() => ({
  auth: vi.fn(),
  session: vi.fn(),
  cleanups: [] as (() => void)[],
}));
vi.mock("@clerk/expo", () => ({ useAuth: provider.auth, useSession: provider.session }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useCallback: <T>(callback: T) => callback,
  useMemo: <T>(compute: () => T) => compute(),
  useRef: <T>(current: T) => ({ current }),
  useState: <T>(initial: T) => [initial, vi.fn()],
  useLayoutEffect: (effect: () => (() => void) | void) => {
    const cleanup = effect();
    if (cleanup) provider.cleanups.push(cleanup);
  },
}));
vi.mock("../components/profile/SetupControls", () => ({
  SetupCard: "card",
  SetupField: "field",
  SetupStatus: "status",
}));
vi.mock("../components/ui/Button", () => ({ Button: "button" }));
vi.mock("../components/ui/Text", () => ({ Text: "text" }));

const familyId = "family_fixture" as FamilyId;
const profileId = "profile_fixture" as ProfileId;
const grantId = "grant_fixture" as NonNullable<Consent["grantId"]>;
const requestId = "request_fixture";
const notices = {
  noticeVersion: "2026-07-10",
  termsVersion: "2026-07-10",
  privacyPolicyVersion: "2026-07-10",
};
const proof = `v1.1800000000000.1800000060000.0123456789abcdef0123456789abcdef.${"a".repeat(64)}`;
const sessionToken = "synthetic-session-token";
const context: ReverificationContext = { userId: "user_fixture", sessionId: "sess_fixture" };

const begin: ReverificationCommand = {
  action: "consentOps:begin",
  payload: {
    familyId,
    ...notices,
    scopes: ["child_session"],
    requestId,
  },
};
const renew: ReverificationCommand = {
  action: "consentOps:renew",
  payload: {
    familyId,
    profileId,
    grantId,
    expectedVersion: 2,
    requestId,
    ...notices,
    scopes: ["child_session", "chapter_capture"],
    confirmSupersession: true,
  },
};
const withdraw: ReverificationCommand = {
  action: "consentOps:withdraw",
  payload: { familyId, grantId, expectedVersion: 2, requestId },
};
const activationPayload: ActivateFirstPayload = {
  familyId,
  grantId,
  expectedVersion: 2,
  requestId,
  displayName: "Synthetic Child",
};
const activate: ReverificationCommand = {
  action: "profiles:activateFirst",
  payload: activationPayload,
};
const callConfirmation = {
  callId: "call_fixture",
  expectedCallVersion: 4,
  expectedAuthorityRevision: 2,
  requestId,
  callerConfirmed: true as const,
};
const lobbyVerify: ReverificationCommand = {
  action: "adultLobby:verify",
  payload: callConfirmation,
};
const confirmHandoff: ReverificationCommand = {
  action: "recordingOps:confirmHandoff",
  payload: callConfirmation,
};
const deleteChapter: ReverificationCommand = {
  action: "chapterDeletion:requestChapterDeletion",
  payload: { chapterId: "chapter_fixture", requestId },
};
const deleteProfile = {
  action: "profileDeletion:request",
  payload: { profileId, requestId: "12345678-1234-4abc-8def-123456789abc" },
} as const satisfies ReverificationCommand;
const exportRequest = {
  action: "privacyExport:request",
  payload: { familyId, requestId: "12345678-1234-4abc-8def-123456789abc" },
} as const satisfies ReverificationCommand;
const exportDownload = {
  action: "privacyExportDelivery:download",
  payload: exportRequest.payload,
} as const satisfies ReverificationCommand;
const exportCommands = [exportRequest, exportDownload] as const;
const adultReturn = {
  action: "childMode:returnToAdult",
  payload: { lockId: "lock_fixture", expectedRevision: 2, requestId },
} as const;
const returnProof = `v2.1800000000000.1800000060000.1799999940000.0123456789abcdef0123456789abcdef.${"a".repeat(64)}`;
const invitationRequestId = "12345678-1234-4abc-8def-123456789abc";
const createInvitation = {
  action: "invitations:createInvitation",
  payload: { profileId, invitedUserId: "adult_fixture", requestId: invitationRequestId },
} as const satisfies ReverificationCommand;
const revokeInvitation = {
  action: "invitations:revokeInvitation",
  payload: {
    invitationId: "invitation_fixture",
    expectedVersion: 1,
    requestId: invitationRequestId,
  },
} as const satisfies ReverificationCommand;
const resendInvitation = {
  ...revokeInvitation,
  action: "invitations:resendInvitation",
} as const satisfies ReverificationCommand;
const removeMember = {
  action: "profileMembers:removeMember",
  payload: {
    profileId,
    memberUserId: "adult_fixture",
    assignmentId: "assignment_fixture",
    expectedUpdatedAt: 1_800_000_000_000,
    requestId: invitationRequestId,
  },
} as const satisfies ReverificationCommand;
const familyAccessCommands = [createInvitation, revokeInvitation, resendInvitation, removeMember];
const familyAccessBearer = `e30.${Buffer.from(
  JSON.stringify({ sub: context.userId, sid: context.sessionId }),
).toString("base64url")}.sig`;
const callConfirmationKeys = [
  "callId",
  "expectedCallVersion",
  "expectedAuthorityRevision",
  "requestId",
  "callerConfirmed",
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean) {
  for (let index = 0; index < 50 && !predicate(); index += 1) await Promise.resolve();
  expect(predicate()).toBe(true);
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeSession(
  options: {
    start?: () => Promise<ClerkSessionVerification>;
    prepare?: () => Promise<ClerkSessionVerification>;
    attempt?: () => Promise<ClerkSessionVerification>;
    getToken?: () => Promise<string | null>;
    id?: string;
  } = {},
) {
  const start = vi.fn(options.start ?? (async () => ({ status: "complete" })));
  const prepare = vi.fn(options.prepare ?? (async () => ({ status: "complete" })));
  const attempt = vi.fn(options.attempt ?? (async () => ({ status: "complete" })));
  const getToken = vi.fn(options.getToken ?? (async () => sessionToken));
  const value: ReverificationClerkSession = {
    id: options.id ?? "sess_fixture",
    startVerification: start,
    prepareFirstFactorVerification: prepare,
    attemptFirstFactorVerification: attempt,
    getToken,
  };
  return { value, start, prepare, attempt, getToken };
}

type IssueProof = (
  command: ReverificationCommand,
  token: string,
  signal: AbortSignal,
) => Promise<IssuerResult>;
type IssueMock = Mock<IssueProof>;

function makeFlow(session = makeSession(), issueProof?: IssueMock) {
  const issue = issueProof ?? vi.fn(async () => ({ ok: true as const, recentAuthProof: proof }));
  let currentContext: ReverificationContext | null = context;
  const flow = createAdultReverificationFlow({
    getContext: () => currentContext,
    getSession: () => session.value,
    issue: (command, token, signal) => issue(command, token, signal),
  });
  return {
    flow,
    issue,
    session,
    setContext: (next: ReverificationContext | null) => {
      currentContext = next;
    },
  };
}

const passwordChallenge: ClerkSessionVerification = {
  status: "needs_first_factor",
  supportedFirstFactors: [{ strategy: "password" }],
};

describe("account deletion reverification", () => {
  const command = {
    action: "accountDeletion:request",
    payload: { requestId: "12345678-1234-4abc-8def-123456789abc" },
  } as const satisfies ReverificationCommand;
  const token = (claims: object) =>
    `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
  const claims = { sub: context.userId, sid: context.sessionId };

  it("issues only the canonical account command and rejects extra fields before Clerk starts", async () => {
    const { flow, session } = makeFlow();
    expect(buildReverificationRequest(command)).toEqual(command);
    for (const payload of [
      { requestId: command.payload.requestId.toUpperCase() },
      { ...command.payload, userId: context.userId },
    ]) {
      expect(buildReverificationRequest({ ...command, payload })).toBeNull();
      await expect(flow.begin({ ...command, payload })).resolves.toEqual({
        kind: "failed",
        failure: "invalid_request",
      });
    }
    expect(session.start).not.toHaveBeenCalled();
  });

  it("runs the existing Clerk factor flow with a fresh session token", async () => {
    const bearer = token(claims);
    const session = makeSession({
      start: async () => passwordChallenge,
      getToken: async () => bearer,
    });
    const { flow, issue } = makeFlow(session);
    await expect(flow.begin(command)).resolves.toMatchObject({ kind: "challenge" });
    await expect(
      flow.submit({ kind: "password", password: "synthetic-password" }),
    ).resolves.toEqual({
      kind: "complete",
      recentAuthProof: proof,
    });
    expect(session.getToken).toHaveBeenCalledWith({ skipCache: true });
    expect(issue).toHaveBeenCalledWith(command, bearer, expect.any(AbortSignal));
  });

  it.each([
    ["malformed", "malformed"],
    ["wrong subject", token({ ...claims, sub: "other_user" })],
    ["wrong sid", token({ ...claims, sid: "other_session" })],
  ])("rejects a %s issuer token without issuing", async (_label, bearer) => {
    const { flow, issue } = makeFlow(makeSession({ getToken: async () => bearer }));
    await expect(flow.begin(command)).resolves.toEqual({
      kind: "failed",
      failure: "session_changed",
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it("rechecks a refreshed issuer token before a second issuance", async () => {
    const getToken = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(token(claims))
      .mockResolvedValueOnce(token({ ...claims, sid: "other_session" }));
    const issue = vi.fn<IssueProof>().mockResolvedValue({ ok: false, failure: "session_rejected" });
    const { flow } = makeFlow(makeSession({ getToken }), issue);
    await expect(flow.begin(command)).resolves.toEqual({
      kind: "failed",
      failure: "session_changed",
    });
    expect(issue).toHaveBeenCalledTimes(1);
  });

  it.each(["session_changed", "cancelled"] as const)(
    "drops a late proof when %s",
    async (failure) => {
      const response = deferred<IssuerResult>();
      const issue = vi.fn<IssueProof>(() => response.promise);
      const { flow, setContext } = makeFlow(
        makeSession({ getToken: async () => token(claims) }),
        issue,
      );
      const pending = flow.begin(command);
      await until(() => issue.mock.calls.length === 1);
      if (failure === "session_changed") setContext({ ...context, sessionId: "other_session" });
      else flow.cancel();
      response.resolve({ ok: true, recentAuthProof: proof });
      await expect(pending).resolves.toEqual({ kind: "failed", failure });
    },
  );
});

describe("profile deletion reverification", () => {
  it("rejects malformed commands before Clerk or the issuer is called", async () => {
    const { flow, session, issue } = makeFlow();
    const malformed = [
      { ...deleteProfile, actorId: context.userId },
      { ...deleteProfile, payload: { requestId: deleteProfile.payload.requestId } },
      { ...deleteProfile, payload: { ...deleteProfile.payload, profileId: "profile/other" } },
      { ...deleteProfile, payload: { ...deleteProfile.payload, requestId } },
      { ...deleteProfile, payload: { ...deleteProfile.payload, familyId } },
      { ...deleteProfile, payload: { ...deleteProfile.payload, recentAuthProof: proof } },
    ];

    for (const value of malformed) {
      const command = value as ReverificationCommand;
      expect(buildReverificationRequest(command)).toBeNull();
      await expect(flow.begin(command)).resolves.toEqual({
        kind: "failed",
        failure: "invalid_request",
      });
    }
    expect(session.start).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it("binds the verified request to the profile selected before the factor prompt", async () => {
    const session = makeSession({
      start: async () => passwordChallenge,
      getToken: async () => familyAccessBearer,
    });
    const { flow, issue } = makeFlow(session);
    const command = { ...deleteProfile, payload: { ...deleteProfile.payload } };

    await expect(flow.begin(command)).resolves.toEqual({
      kind: "challenge",
      challenge: { kind: "password" },
    });
    command.payload.profileId = "profile_other" as typeof profileId;
    await expect(
      flow.submit({ kind: "password", password: "synthetic-password" }),
    ).resolves.toEqual({ kind: "complete", recentAuthProof: proof });
    expect(session.getToken.mock.calls).toEqual([[{ skipCache: true }]]);
    expect(issue.mock.calls).toEqual([
      [deleteProfile, familyAccessBearer, expect.any(AbortSignal)],
    ]);
  });

  it("rejects a bearer for a different adult before issuing a profile proof", async () => {
    const claims = { sub: "user_other", sid: context.sessionId };
    const bearer = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    const { flow, issue } = makeFlow(makeSession({ getToken: async () => bearer }));

    await expect(flow.begin(deleteProfile)).resolves.toEqual({
      kind: "failed",
      failure: "session_changed",
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it.each(["session_changed", "cancelled"] as const)(
    "drops a delayed profile proof when %s",
    async (failure) => {
      const response = deferred<IssuerResult>();
      const started = deferred<AbortSignal>();
      const issue = vi.fn<IssueProof>((_command, _token, signal) => {
        started.resolve(signal);
        return response.promise;
      });
      const { flow, setContext } = makeFlow(
        makeSession({ getToken: async () => familyAccessBearer }),
        issue,
      );

      const pending = flow.begin(deleteProfile);
      const signal = await started.promise;
      if (failure === "session_changed") setContext({ ...context, userId: "user_other" });
      else flow.cancel();
      response.resolve({ ok: true, recentAuthProof: proof });

      await expect(pending).resolves.toEqual({ kind: "failed", failure });
      expect(signal.aborted).toBe(true);
    },
  );
});

describe("family access reverification", () => {
  it.each(familyAccessCommands)(
    "submits the exact $action command with a fresh bearer",
    async (command) => {
      const session = makeSession({
        start: async () => passwordChallenge,
        getToken: async () => familyAccessBearer,
      });
      const { flow, issue } = makeFlow(session);
      const input = { ...command, payload: { ...command.payload } } as ReverificationCommand;
      await expect(flow.begin(input)).resolves.toMatchObject({ kind: "challenge" });
      input.payload.requestId = "changed_after_prompt";
      if (input.action === "profileMembers:removeMember") {
        input.payload.assignmentId = "sibling_assignment";
        input.payload.expectedUpdatedAt += 1;
      }

      await expect(
        flow.submit({ kind: "password", password: "synthetic-password" }),
      ).resolves.toEqual({ kind: "complete", recentAuthProof: proof });
      expect(session.getToken.mock.calls).toEqual([[{ skipCache: true }]]);
      expect(issue.mock.calls).toEqual([[command, familyAccessBearer, expect.any(AbortSignal)]]);
    },
  );

  it.each(familyAccessCommands)(
    "rejects malformed $action commands before Clerk starts",
    async (command) => {
      const { flow, session, issue } = makeFlow();
      const malformed = [
        { ...command, actorId: context.userId },
        { ...command, payload: { ...command.payload, familyId } },
        { ...command, payload: { ...command.payload, recentAuthProof: proof } },
        { ...command, payload: { ...command.payload, requestId: requestId } },
        {
          ...command,
          payload: { ...command.payload, requestId: invitationRequestId.toUpperCase() },
        },
        { ...command, payload: { ...command.payload, requestId: undefined } },
        { ...command, action: `${command.action}Unknown` },
        ...("invitationId" in command.payload
          ? [
              { ...command, payload: { ...command.payload, invitationId: "invalid id" } },
              ...[0, 1.5, Number.MAX_SAFE_INTEGER].map((expectedVersion) => ({
                ...command,
                payload: { ...command.payload, expectedVersion },
              })),
            ]
          : "invitedUserId" in command.payload
            ? [
                { ...command, payload: { ...command.payload, profileId: "x".repeat(129) } },
                { ...command, payload: { ...command.payload, invitedUserId: "invalid id" } },
              ]
            : [
                { ...command, payload: { ...command.payload, profileId: "x".repeat(129) } },
                { ...command, payload: { ...command.payload, memberUserId: "invalid id" } },
                { ...command, payload: { ...command.payload, assignmentId: undefined } },
                { ...command, payload: { ...command.payload, assignmentId: "invalid id" } },
                ...[-1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((expectedUpdatedAt) => ({
                  ...command,
                  payload: { ...command.payload, expectedUpdatedAt },
                })),
              ]),
      ];
      for (const value of malformed) {
        const input = value as ReverificationCommand;
        expect(buildReverificationRequest(input)).toBeNull();
        await expect(flow.begin(input)).resolves.toEqual({
          kind: "failed",
          failure: "invalid_request",
        });
      }
      expect(session.start).not.toHaveBeenCalled();
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it.each([resendInvitation, removeMember])(
    "discards a delayed $action proof after the adult session changes",
    async (command) => {
      const response = deferred<IssuerResult>();
      const started = deferred<AbortSignal>();
      const issue = vi.fn<IssueProof>((_command, _token, signal) => {
        started.resolve(signal);
        return response.promise;
      });
      const { flow, setContext } = makeFlow(
        makeSession({ getToken: async () => familyAccessBearer }),
        issue,
      );
      const verification = flow.begin(command);
      const signal = await started.promise;
      setContext({ ...context, sessionId: "sess_other" });
      response.resolve({ ok: true, recentAuthProof: proof });
      await expect(verification).resolves.toEqual({ kind: "failed", failure: "session_changed" });
      expect(signal.aborted).toBe(true);
    },
  );

  it("rejects a removal bearer from another Clerk session before issuing a proof", async () => {
    const otherBearer = `e30.${Buffer.from(
      JSON.stringify({ sub: context.userId, sid: "sess_other" }),
    ).toString("base64url")}.sig`;
    const { flow, issue } = makeFlow(makeSession({ getToken: async () => otherBearer }));

    await expect(flow.begin(removeMember)).resolves.toEqual({
      kind: "failed",
      failure: "session_changed",
    });
    expect(issue).not.toHaveBeenCalled();
  });

  it("leaves same-format action binding to the shared proof verifier", async () => {
    const nowMs = 1_800_000_000_000;
    const binding = {
      ...revokeInvitation,
      key: "synthetic-key-for-invitation-tests-only",
      identity: {
        issuer: "https://clerk.example.test",
        subject: context.userId,
        sid: context.sessionId,
      },
      environment: "test",
      nowMs,
    };
    const wrongActionProof = await issueRecentAuthProof({
      ...binding,
      claims: { fva: [0, -1], iat: nowMs / 1000, exp: nowMs / 1000 + 60 },
    });
    expect(wrongActionProof).toEqual(expect.any(String));
    expect(await verifyRecentAuthProof({ ...binding, proof: wrongActionProof })).toBe(true);
    expect(
      await verifyRecentAuthProof({ ...binding, ...resendInvitation, proof: wrongActionProof }),
    ).toBe(false);
  });

  it("binds the removal proof to the exact assignment and its expected timestamp", async () => {
    const nowMs = 1_800_000_000_000;
    const binding = {
      ...removeMember,
      key: "synthetic-key-for-removal-tests-only",
      identity: {
        issuer: "https://clerk.example.test",
        subject: context.userId,
        sid: context.sessionId,
      },
      environment: "test",
      nowMs,
    };
    const issuedProof = await issueRecentAuthProof({
      ...binding,
      claims: { fva: [0, -1], iat: nowMs / 1000, exp: nowMs / 1000 + 60 },
    });
    expect(issuedProof).toEqual(expect.any(String));
    const verification = { ...binding, proof: issuedProof };
    expect(await verifyRecentAuthProof(verification)).toBe(true);
    for (const changed of [
      { assignmentId: "sibling_assignment" },
      { expectedUpdatedAt: removeMember.payload.expectedUpdatedAt + 1 },
    ]) {
      expect(
        await verifyRecentAuthProof({
          ...verification,
          payload: { ...removeMember.payload, ...changed },
        }),
      ).toBe(false);
    }
    expect(await verifyRecentAuthProof({ ...verification, ...revokeInvitation })).toBe(false);
  });

  function mountProvider(fetchMock: ReverificationFetch) {
    vi.stubGlobal("React", React);
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("EXPO_PUBLIC_STORYTIME_API_URL", "https://storytime.example.test");
    provider.auth.mockReturnValue(context);
    provider.session.mockReturnValue({
      session: makeSession({ getToken: async () => familyAccessBearer }).value,
    });
    // Invoke the real provider with synchronous hook stubs and capture its context callback.
    const element = AdultReverificationProvider({}) as React.ReactElement<{ value: RunWithProof }>;
    return element.props.value;
  }

  function unmountProvider() {
    for (const cleanup of provider.cleanups.splice(0)) cleanup();
  }

  it.each(familyAccessCommands)(
    "runs one callback for $action despite a concurrent run",
    async (command) => {
      const response = deferred<Response>();
      const fetchMock = vi.fn<ReverificationFetch>(() => response.promise);
      const runWithProof = mountProvider(fetchMock);
      const mutate = vi.fn(async (_args: object) => "committed");
      const send = (recentAuthProof: string) => mutate({ ...command.payload, recentAuthProof });
      try {
        const attempt = runWithProof(command, send);
        await expect(runWithProof(command, send)).rejects.toMatchObject({
          code: "reverification_busy",
        });
        await until(() => fetchMock.mock.calls.length === 1);
        expect(fetchMock.mock.calls).toEqual([
          [
            "https://storytime.example.test/api/adult/reverification",
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${familyAccessBearer}`,
                "content-type": "application/json",
              },
              body: JSON.stringify(command),
              signal: expect.any(AbortSignal),
            },
          ],
        ]);
        expect(mutate).not.toHaveBeenCalled();
        response.resolve(jsonResponse({ recentAuthProof: proof }));
        await expect(attempt).resolves.toBe("committed");
        expect(mutate.mock.calls).toEqual([[{ ...command.payload, recentAuthProof: proof }]]);
      } finally {
        unmountProvider();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each([
    [revokeInvitation, "cancelled"],
    [revokeInvitation, "malformed_response"],
    [removeMember, "cancelled"],
    [removeMember, "malformed_response"],
  ] as const)("skips the mutation callback for %j on %s", async (command, failure) => {
    const response = deferred<Response>();
    const started = deferred<AbortSignal>();
    const runWithProof = mountProvider(async (_url, init) => {
      if (!init?.signal) throw new Error("Missing abort signal");
      started.resolve(init.signal);
      return response.promise;
    });
    const send = vi.fn(async () => "committed");
    try {
      const attempt = runWithProof(command, send);
      const signal = await started.promise;
      if (failure === "cancelled") {
        unmountProvider();
        expect(signal.aborted).toBe(true);
      }
      response.resolve(
        jsonResponse({ recentAuthProof: failure === "cancelled" ? proof : returnProof }),
      );
      await expect(attempt).rejects.toMatchObject({ code: `reverification_${failure}` });
      expect(send).not.toHaveBeenCalled();
    } finally {
      unmountProvider();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe("issuer request construction", () => {
  it("builds a strict return command and refuses client session or factor claims", () => {
    expect(buildReverificationRequest(adultReturn)).toEqual(adultReturn);
    for (const extra of [{ sessionId: context.sessionId }, { factorVerifiedAfterMs: 100 }]) {
      expect(
        buildReverificationRequest({
          ...adultReturn,
          payload: { ...adultReturn.payload, ...extra },
        }),
      ).toBeNull();
    }
  });
  it.each([
    [
      "begin",
      begin,
      ["familyId", "noticeVersion", "privacyPolicyVersion", "termsVersion", "scopes", "requestId"],
    ],
    [
      "renew",
      renew,
      [
        "familyId",
        "profileId",
        "grantId",
        "expectedVersion",
        "requestId",
        "noticeVersion",
        "privacyPolicyVersion",
        "termsVersion",
        "scopes",
        "confirmSupersession",
      ],
    ],
    ["withdraw", withdraw, ["familyId", "grantId", "expectedVersion", "requestId"]],
    [
      "activation",
      activate,
      ["familyId", "grantId", "expectedVersion", "requestId", "displayName"],
    ],
    ["adult lobby verify", lobbyVerify, callConfirmationKeys],
    ["recording handoff", confirmHandoff, callConfirmationKeys],
    ["chapter deletion", deleteChapter, ["chapterId", "requestId"]],
    ["profile deletion", deleteProfile, ["profileId", "requestId"]],
    ["privacy export", exportRequest, ["familyId", "requestId"]],
    ["privacy export download", exportDownload, ["familyId", "requestId"]],
  ] as const)("builds the exact %s body", (_label, command, expectedKeys) => {
    const built = buildReverificationRequest(command);
    expect(built).not.toBeNull();
    expect(built?.action).toBe(command.action);
    expect(Object.keys(built!.payload)).toEqual(expectedKeys);
    expect(built!.payload).toEqual(command.payload);
  });

  it("drops an undefined optional profile target exactly as JSON would", () => {
    const command = {
      action: "consentOps:withdraw",
      payload: { ...withdraw.payload, profileId: undefined },
    } as ReverificationCommand;
    expect(buildReverificationRequest(command)?.payload).toEqual(withdraw.payload);
  });

  it.each([
    ["unknown action", { action: "consentOps:reconcile", payload: begin.payload }],
    [
      "extra proof field",
      { action: "consentOps:begin", payload: { ...begin.payload, recentAuthProof: proof } },
    ],
    ["client timestamp", { action: "consentOps:begin", payload: { ...begin.payload, iat: 1 } }],
    [
      "client factor age",
      { action: "consentOps:begin", payload: { ...begin.payload, fva: [0, -1] } },
    ],
    [
      "missing request id",
      { action: "consentOps:begin", payload: { ...begin.payload, requestId: undefined } },
    ],
    [
      "bad request id",
      { action: "consentOps:withdraw", payload: { ...withdraw.payload, requestId: "a/b" } },
    ],
    [
      "bad version",
      { action: "consentOps:withdraw", payload: { ...withdraw.payload, expectedVersion: 0 } },
    ],
    [
      "fractional version",
      { action: "consentOps:withdraw", payload: { ...withdraw.payload, expectedVersion: 1.5 } },
    ],
    [
      "unknown scope",
      { action: "consentOps:begin", payload: { ...begin.payload, scopes: ["admin"] } },
    ],
    [
      "duplicate scope",
      {
        action: "consentOps:begin",
        payload: { ...begin.payload, scopes: ["child_session", "child_session"] },
      },
    ],
    ["empty scopes", { action: "consentOps:begin", payload: { ...begin.payload, scopes: [] } }],
    [
      "untrimmed notice",
      { action: "consentOps:begin", payload: { ...begin.payload, noticeVersion: " v1 " } },
    ],
    [
      "missing display name",
      {
        action: "profiles:activateFirst",
        payload: { ...activationPayload, displayName: undefined },
      },
    ],
    [
      "padded display name",
      {
        action: "profiles:activateFirst",
        payload: { ...activationPayload, displayName: " Child " },
      },
    ],
    [
      "control character in display name",
      {
        action: "profiles:activateFirst",
        payload: { ...activationPayload, displayName: "A\u0000B" },
      },
    ],
    [
      "too long display name",
      {
        action: "profiles:activateFirst",
        payload: { ...activationPayload, displayName: "A".repeat(41) },
      },
    ],
    [
      "non-boolean confirmation",
      { action: "consentOps:renew", payload: { ...renew.payload, confirmSupersession: "yes" } },
    ],
    [
      "unconfirmed lobby verification",
      { action: "adultLobby:verify", payload: { ...callConfirmation, callerConfirmed: false } },
    ],
    [
      "string caller confirmation",
      {
        action: "recordingOps:confirmHandoff",
        payload: { ...callConfirmation, callerConfirmed: "true" },
      },
    ],
    [
      "missing call id",
      { action: "adultLobby:verify", payload: { ...callConfirmation, callId: undefined } },
    ],
    [
      "malformed call id",
      { action: "adultLobby:verify", payload: { ...callConfirmation, callId: "call/1" } },
    ],
    [
      "zero lobby version",
      {
        action: "adultLobby:verify",
        payload: { ...callConfirmation, expectedCallVersion: 0 },
      },
    ],
    [
      "fractional authority revision",
      {
        action: "recordingOps:confirmHandoff",
        payload: { ...callConfirmation, expectedAuthorityRevision: 1.5 },
      },
    ],
    [
      "handoff proof field",
      {
        action: "recordingOps:confirmHandoff",
        payload: { ...callConfirmation, recentAuthProof: proof },
      },
    ],
    ["array command", [begin]],
    ["null payload", { action: "consentOps:begin", payload: null }],
  ])("refuses %s before any request", (_label, command) => {
    expect(buildReverificationRequest(command as ReverificationCommand)).toBeNull();
  });

  it("canonicalizes object order without reordering scopes or changing values", () => {
    const built = buildReverificationRequest({
      action: "consentOps:renew",
      payload: {
        confirmSupersession: true,
        scopes: ["chapter_capture", "child_session"],
        termsVersion: notices.termsVersion,
        profileId,
        privacyPolicyVersion: notices.privacyPolicyVersion,
        noticeVersion: notices.noticeVersion,
        requestId,
        expectedVersion: 2,
        grantId,
        familyId,
      } as ReverificationCommand["payload"] as never,
    });
    expect(built?.payload).toEqual({
      ...renew.payload,
      scopes: ["chapter_capture", "child_session"],
    });
    expect((built?.payload.scopes as string[]).join(",")).toBe("chapter_capture,child_session");
  });
});

describe("reverification API base URL", () => {
  it("normalizes the configured web API origin and permits development loopback HTTP", () => {
    expect(normalizeReverificationApiBaseUrl("https://api.storytime.test/")).toBe(
      "https://api.storytime.test",
    );
    expect(normalizeReverificationApiBaseUrl("https://api.storytime.test/base/")).toBe(
      "https://api.storytime.test/base",
    );
    expect(normalizeReverificationApiBaseUrl("http://localhost:3000")).toBe(
      "http://localhost:3000",
    );
    expect(normalizeReverificationApiBaseUrl("http://127.0.0.1:3000/")).toBe(
      "http://127.0.0.1:3000",
    );
  });

  it.each([
    ["missing", undefined],
    ["padded", " https://api.storytime.test"],
    ["plain http", "http://api.storytime.test"],
    ["credentials", "https://user:pass@api.storytime.test"],
    ["query", "https://api.storytime.test?redirect=evil"],
    ["hash", "https://api.storytime.test#fragment"],
    ["not a URL", "storytime"],
    ["too long", `https://${"a".repeat(2048)}.test`],
  ])("rejects %s configuration", (_label, value) => {
    expect(normalizeReverificationApiBaseUrl(value)).toBeNull();
    expect(readReverificationApiBaseUrl({ EXPO_PUBLIC_STORYTIME_API_URL: value })).toBeNull();
  });

  it("reads only the documented public API variable", () => {
    expect(
      readReverificationApiBaseUrl({
        EXPO_PUBLIC_STORYTIME_API_URL: "https://api.storytime.test",
      }),
    ).toBe("https://api.storytime.test");
    expect(readReverificationApiBaseUrl({})).toBeNull();
  });
});

describe("issuer HTTP contract", () => {
  it("accepts the factor-bound proof only for the exact adult return action", async () => {
    const fetch = vi.fn<ReverificationFetch>();
    fetch.mockResolvedValueOnce(jsonResponse({ recentAuthProof: returnProof }));
    fetch.mockResolvedValueOnce(jsonResponse({ recentAuthProof: proof }));
    fetch.mockResolvedValueOnce(jsonResponse({ recentAuthProof: returnProof }));
    const input = { apiBaseUrl: "https://app.example", sessionToken, fetch };

    await expect(requestRecentAuthProof({ ...input, command: adultReturn })).resolves.toEqual({
      ok: true,
      recentAuthProof: returnProof,
    });
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "https://app.example/api/adult/reverification",
      expect.objectContaining({ body: JSON.stringify(adultReturn) }),
    );
    await expect(requestRecentAuthProof({ ...input, command: adultReturn })).resolves.toEqual({
      ok: false,
      failure: "malformed_response",
    });
    await expect(requestRecentAuthProof({ ...input, command: confirmHandoff })).resolves.toEqual({
      ok: false,
      failure: "malformed_response",
    });
  });
  it.each([renew, deleteChapter, deleteProfile, ...exportCommands])(
    "sends the exact $action command and accepts one opaque proof",
    async (command) => {
      const fetchMock = vi
        .fn<ReverificationFetch>()
        .mockResolvedValue(jsonResponse({ recentAuthProof: proof }));

      const result = await requestRecentAuthProof({
        command,
        sessionToken,
        apiBaseUrl: "https://api.storytime.test/",
        fetch: fetchMock,
      });

      expect(result).toEqual({ ok: true, recentAuthProof: proof });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://api.storytime.test/api/adult/reverification");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toEqual({
        authorization: `Bearer ${sessionToken}`,
        "content-type": "application/json",
      });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(body).toEqual(command);
      expect(recentAuthPayloadSchema.parse(body)).toEqual(command);
      expect(Object.keys(body)).toEqual(["action", "payload"]);
      expect(String(init?.body)).not.toMatch(
        /synthetic-session-token|storytime_reauthenticated_at|\bfva\b|\brecentAuthProof\b/,
      );
    },
  );

  const invalidExportInputs = [
    ["missing family", { action: exportRequest.action, payload: { requestId } }],
    [
      "invalid family",
      { ...exportRequest, payload: { ...exportRequest.payload, familyId: "a/b" } },
    ],
    ["missing request ID", { action: exportRequest.action, payload: { familyId } }],
    ["legacy request ID", { ...exportRequest, payload: { ...exportRequest.payload, requestId } }],
    [
      "wrong UUID version",
      {
        ...exportRequest,
        payload: { ...exportRequest.payload, requestId: "12345678-1234-1abc-8def-123456789abc" },
      },
    ],
    [
      "wrong UUID variant",
      {
        ...exportRequest,
        payload: { ...exportRequest.payload, requestId: "12345678-1234-4abc-0def-123456789abc" },
      },
    ],
    ["extra payload field", { ...exportRequest, payload: { ...exportRequest.payload, profileId } }],
    ["extra top-level field", { ...exportRequest, recentAuthProof: proof }],
    [
      "extra undefined field",
      { ...exportRequest, payload: { ...exportRequest.payload, profileId: undefined } },
    ],
  ] as const;

  it.each(
    exportCommands.flatMap(({ action }) =>
      invalidExportInputs.map(([label, input]) => [action, label, { ...input, action }] as const),
    ),
  )("refuses %s before network access for %s", async (_action, _label, input) => {
    const command = input as ReverificationCommand;
    const fetchMock = vi.fn<ReverificationFetch>();
    await expect(
      requestRecentAuthProof({
        command,
        sessionToken,
        apiBaseUrl: "https://api.storytime.test",
        fetch: fetchMock,
      }),
    ).resolves.toEqual({ ok: false, failure: "invalid_request" });
    expect(fetchMock).not.toHaveBeenCalled();

    const { flow, issue, session } = makeFlow();
    await expect(flow.begin(command)).resolves.toEqual({
      kind: "failed",
      failure: "invalid_request",
    });
    expect(session.start).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it.each(exportCommands)(
    "rejects a child-mode return proof in a $action response",
    async (command) => {
      const fetchMock = vi
        .fn<ReverificationFetch>()
        .mockResolvedValue(jsonResponse({ recentAuthProof: returnProof }));
      await expect(
        requestRecentAuthProof({
          command,
          sessionToken,
          apiBaseUrl: "https://api.storytime.test",
          fetch: fetchMock,
        }),
      ).resolves.toEqual({ ok: false, failure: "malformed_response" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["missing chapter", { requestId }],
    ["invalid chapter", { ...deleteChapter.payload, chapterId: "chapter/other" }],
    ["invalid request", { ...deleteChapter.payload, requestId: "" }],
    ["call instead of chapter", { callId: "call_fixture", requestId }],
    ["extra call", { ...deleteChapter.payload, callId: "call_fixture" }],
    ["extra proof", { ...deleteChapter.payload, recentAuthProof: proof }],
    ["extra undefined field", { ...deleteChapter.payload, familyId: undefined }],
    ["wrong action", deleteChapter.payload, "adultLobby:verify"],
  ] as const)("refuses chapter proof issuance for %s", async (...[_label, payload, action]) => {
    const fetchMock = vi.fn<ReverificationFetch>();
    await expect(
      requestRecentAuthProof({
        command: { action: action ?? deleteChapter.action, payload } as ReverificationCommand,
        sessionToken,
        apiBaseUrl: "https://api.storytime.test",
        fetch: fetchMock,
      }),
    ).resolves.toEqual({ ok: false, failure: "invalid_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a missing or oversized session token before issuing", async () => {
    const fetchMock = vi.fn<ReverificationFetch>();
    for (const token of [undefined, null, "", "   ", "a".repeat(8_193)]) {
      await expect(
        requestRecentAuthProof({
          command: begin,
          sessionToken: token,
          apiBaseUrl: "https://api.storytime.test",
          fetch: fetchMock,
        }),
      ).resolves.toEqual({ ok: false, failure: "session_rejected" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an invalid command before issuing", async () => {
    const fetchMock = vi.fn<ReverificationFetch>();
    await expect(
      requestRecentAuthProof({
        command: {
          action: "consentOps:begin",
          payload: { ...begin.payload, recentAuthProof: proof },
        } as ReverificationCommand,
        sessionToken,
        apiBaseUrl: "https://api.storytime.test",
        fetch: fetchMock,
      }),
    ).resolves.toEqual({ ok: false, failure: "invalid_request" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [400, "invalid_request"],
    [401, "session_rejected"],
    [403, "unavailable"],
    [404, "disabled"],
    [413, "invalid_request"],
    [415, "invalid_request"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("maps issuer status %i to %s without parsing private detail", async (status, failure) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ error: "synthetic private detail" }, status));
    const result = await requestRecentAuthProof({
      command: begin,
      sessionToken,
      apiBaseUrl: "https://api.storytime.test",
      fetch: fetchMock,
    });
    expect(result).toEqual({ ok: false, failure });
    expect(JSON.stringify(result)).not.toContain("synthetic private detail");
  });

  it("carries the server retry window for a rate limit", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ error: "rate_limited" }, 429, { "retry-after": "42" }));
    await expect(
      requestRecentAuthProof({
        command: begin,
        sessionToken,
        apiBaseUrl: "https://api.storytime.test",
        fetch: fetchMock,
      }),
    ).resolves.toEqual({ ok: false, failure: "rate_limited", retryAfterSeconds: 42 });
  });

  it("defaults an invalid Retry-After header to sixty seconds", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ error: "rate_limited" }, 429, { "retry-after": "later" }));
    const result = await requestRecentAuthProof({
      command: begin,
      sessionToken,
      apiBaseUrl: "https://api.storytime.test",
      fetch: fetchMock,
    });
    expect(result).toMatchObject({ failure: "rate_limited", retryAfterSeconds: 60 });
  });

  it.each([
    [
      "non-JSON content type",
      () => new Response(JSON.stringify({ recentAuthProof: proof }), { status: 200 }),
    ],
    [
      "invalid JSON",
      () =>
        new Response("{not-json", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    ],
    ["extra fields", () => jsonResponse({ recentAuthProof: proof, extra: true })],
    ["wrong property", () => jsonResponse({ proof })],
    ["invalid proof", () => jsonResponse({ recentAuthProof: "opaque-looking-but-invalid" })],
    ["non-string proof", () => jsonResponse({ recentAuthProof: 42 })],
    ["array body", () => jsonResponse([proof])],
  ])("fails closed on a malformed 200 response: %s", async (_label, response) => {
    const fetchMock = vi.fn<ReverificationFetch>().mockResolvedValue(response());
    await expect(
      requestRecentAuthProof({
        command: begin,
        sessionToken,
        apiBaseUrl: "https://api.storytime.test",
        fetch: fetchMock,
      }),
    ).resolves.toEqual({ ok: false, failure: "malformed_response" });
  });

  it("maps a transport failure without leaking it", async () => {
    const fetchMock = vi
      .fn<ReverificationFetch>()
      .mockRejectedValue(new Error("private network detail"));
    const result = await requestRecentAuthProof({
      command: begin,
      sessionToken,
      apiBaseUrl: "https://api.storytime.test",
      fetch: fetchMock,
    });
    expect(result).toEqual({ ok: false, failure: "network_error" });
    expect(JSON.stringify(result)).not.toContain("private network detail");
  });

  it("aborts a stalled request at the bounded timeout without sleeping", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<ReverificationFetch>(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("synthetic abort", "AbortError")),
            );
          }),
      );
      const pending = requestRecentAuthProof({
        command: begin,
        sessionToken,
        apiBaseUrl: "https://api.storytime.test",
        fetch: fetchMock,
        timeoutMs: 5_000,
      });
      await vi.advanceTimersByTimeAsync(5_001);
      await expect(pending).resolves.toEqual({ ok: false, failure: "network_error" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed without the configured API URL", async () => {
    const original = process.env.EXPO_PUBLIC_STORYTIME_API_URL;
    delete process.env.EXPO_PUBLIC_STORYTIME_API_URL;
    const fetchMock = vi.fn<ReverificationFetch>();
    try {
      await expect(
        requestRecentAuthProof({ command: begin, sessionToken, fetch: fetchMock }),
      ).resolves.toEqual({ ok: false, failure: "unavailable" });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.EXPO_PUBLIC_STORYTIME_API_URL;
      else process.env.EXPO_PUBLIC_STORYTIME_API_URL = original;
    }
  });
});

describe("Clerk adult verification flow", () => {
  it("requires an explicit factor submission for adult return, even when Clerk reports complete early", async () => {
    const alreadyComplete = makeFlow();
    await expect(alreadyComplete.flow.begin(adultReturn)).resolves.toEqual({
      kind: "failed",
      failure: "verification_failed",
    });
    expect(alreadyComplete.issue).not.toHaveBeenCalled();

    const prepareComplete = makeFlow(
      makeSession({
        start: async () => ({
          status: "needs_first_factor",
          supportedFirstFactors: [{ strategy: "email_code", emailAddressId: "email_fixture" }],
        }),
      }),
    );
    await expect(prepareComplete.flow.begin(adultReturn)).resolves.toEqual({
      kind: "failed",
      failure: "verification_failed",
    });
    expect(prepareComplete.issue).not.toHaveBeenCalled();
  });

  it("uses the originally requested return operation after a Clerk factor is submitted", async () => {
    const session = makeSession({ start: async () => passwordChallenge });
    const issueProof = vi
      .fn<IssueProof>()
      .mockResolvedValue({ ok: true, recentAuthProof: returnProof });
    const { flow, issue } = makeFlow(session, issueProof);
    const command = { ...adultReturn, payload: { ...adultReturn.payload, expectedRevision: 2 } };
    await expect(flow.begin(command)).resolves.toEqual({
      kind: "challenge",
      challenge: { kind: "password" },
    });
    command.payload.expectedRevision = 3;
    await expect(
      flow.submit({ kind: "password", password: "synthetic-password" }),
    ).resolves.toEqual({ kind: "complete", recentAuthProof: returnProof });
    expect(session.getToken).toHaveBeenCalledWith({ skipCache: true });
    expect(issue).toHaveBeenCalledWith(adultReturn, sessionToken, expect.any(AbortSignal));
  });

  it("discards a return proof if the Clerk session changes during issuance", async () => {
    const pending = deferred<IssuerResult>();
    const started = deferred<void>();
    const issueProof = vi.fn<IssueProof>(() => {
      started.resolve();
      return pending.promise;
    });
    const { flow, setContext } = makeFlow(
      makeSession({ start: async () => passwordChallenge }),
      issueProof,
    );
    await flow.begin(adultReturn);
    const result = flow.submit({ kind: "password", password: "synthetic-password" });
    await started.promise;
    setContext({ ...context, sessionId: "sess_other" });
    pending.resolve({ ok: true, recentAuthProof: returnProof });
    await expect(result).resolves.toEqual({ kind: "failed", failure: "session_changed" });
  });

  it.each(
    exportCommands.flatMap((command) =>
      (["cancelled", "session_changed"] as const).map((failure) => ({
        command,
        action: command.action,
        failure,
      })),
    ),
  )("discards a late $action proof when verification is $failure", async ({ command, failure }) => {
    const response = deferred<IssuerResult>();
    const started = deferred<AbortSignal>();
    const issueProof = vi.fn<IssueProof>((_command, _token, signal) => {
      started.resolve(signal);
      return response.promise;
    });
    const { flow, setContext } = makeFlow(makeSession(), issueProof);

    const pending = flow.begin(command);
    const signal = await started.promise;
    expect(issueProof).toHaveBeenCalledTimes(1);
    expect(issueProof).toHaveBeenCalledWith(command, sessionToken, signal);
    if (failure === "cancelled") {
      flow.cancel();
      expect(signal.aborted).toBe(true);
    } else {
      setContext({ ...context, sessionId: "sess_other" });
    }
    response.resolve({ ok: true, recentAuthProof: proof });
    await expect(pending).resolves.toEqual({ kind: "failed", failure });
    expect(signal.aborted).toBe(true);
  });

  it("issues a proof when Clerk reports the session already verified", async () => {
    const session = makeSession();
    const { flow, issue } = makeFlow(session);

    await expect(flow.begin(begin)).resolves.toEqual({
      kind: "complete",
      recentAuthProof: proof,
    });
    expect(session.start).toHaveBeenCalledWith({ level: "first_factor" });
    expect(session.getToken).toHaveBeenCalledWith({ skipCache: true });
    expect(issue).toHaveBeenCalledWith(begin, sessionToken, expect.any(AbortSignal));
    expect(session.prepare).not.toHaveBeenCalled();
    expect(session.attempt).not.toHaveBeenCalled();
  });

  it("rechecks the adult context exactly once before resuming", async () => {
    const getContext = vi.fn(() => context);
    const session = makeSession();
    const flow = createAdultReverificationFlow({
      getContext,
      getSession: () => session.value,
      issue: async () => ({ ok: true, recentAuthProof: proof }),
    });
    await flow.begin(begin);
    expect(getContext).toHaveBeenCalledTimes(2);
  });

  it.each([begin, exportDownload])("challenges a password factor for $action", async (command) => {
    const session = makeSession({ start: async () => passwordChallenge });
    const { flow, issue } = makeFlow(session);

    await expect(flow.begin(command)).resolves.toEqual({
      kind: "challenge",
      challenge: { kind: "password" },
    });
    await expect(
      flow.submit({ kind: "password", password: "synthetic-password" }),
    ).resolves.toEqual({
      kind: "complete",
      recentAuthProof: proof,
    });
    expect(session.attempt).toHaveBeenCalledWith({
      strategy: "password",
      password: "synthetic-password",
    });
    expect(session.getToken).toHaveBeenCalledWith({ skipCache: true });
    expect(issue).toHaveBeenCalledWith(command, sessionToken, expect.any(AbortSignal));
  });

  it("issues separate action-bound proofs for lobby verification and handoff", async () => {
    const session = makeSession();
    const { flow, issue } = makeFlow(session);

    await expect(flow.begin(lobbyVerify)).resolves.toEqual({
      kind: "complete",
      recentAuthProof: proof,
    });
    await expect(flow.begin(confirmHandoff)).resolves.toEqual({
      kind: "complete",
      recentAuthProof: proof,
    });
    expect(vi.mocked(issue).mock.calls.map(([command]) => command.action)).toEqual([
      "adultLobby:verify",
      "recordingOps:confirmHandoff",
    ]);
    expect(vi.mocked(issue).mock.calls[0]?.[0].payload).toEqual(callConfirmation);
    expect(vi.mocked(issue).mock.calls[1]?.[0].payload).toEqual(callConfirmation);
    expect(session.start).toHaveBeenCalledTimes(2);
    expect(session.getToken).toHaveBeenCalledTimes(2);
  });

  it("prepares and submits an email code challenge", async () => {
    const session = makeSession({
      start: async () => ({
        status: "needs_first_factor",
        supportedFirstFactors: [
          {
            strategy: "email_code",
            emailAddressId: "email_fixture",
            safeIdentifier: "s***@example.test",
          },
        ],
      }),
      prepare: async () => ({
        status: "needs_first_factor",
        supportedFirstFactors: [],
      }),
    });
    const { flow } = makeFlow(session);

    await expect(flow.begin(begin)).resolves.toEqual({
      kind: "challenge",
      challenge: { kind: "email_code", identifier: "s***@example.test" },
    });
    expect(session.prepare).toHaveBeenCalledWith({
      strategy: "email_code",
      emailAddressId: "email_fixture",
    });
    await expect(flow.submit({ kind: "email_code", code: "123456" })).resolves.toMatchObject({
      kind: "complete",
    });
    expect(session.attempt).toHaveBeenCalledWith({ strategy: "email_code", code: "123456" });
  });

  it("prepares and submits a phone code challenge", async () => {
    const session = makeSession({
      start: async () => ({
        status: "needs_first_factor",
        supportedFirstFactors: [
          { strategy: "phone_code", phoneNumberId: "phone_fixture", safeIdentifier: "+1***" },
        ],
      }),
      prepare: async () => ({ status: "needs_first_factor" }),
    });
    const { flow } = makeFlow(session);

    await expect(flow.begin(begin)).resolves.toEqual({
      kind: "challenge",
      challenge: { kind: "phone_code", identifier: "+1***" },
    });
    await expect(flow.submit({ kind: "phone_code", code: "654321" })).resolves.toMatchObject({
      kind: "complete",
    });
    expect(session.attempt).toHaveBeenCalledWith({ strategy: "phone_code", code: "654321" });
  });

  it.each([
    ["no factors", null],
    ["empty factors", []],
    ["passkey only", [{ strategy: "passkey" }]],
    ["email code without an address", [{ strategy: "email_code" }]],
    ["phone code without a number", [{ strategy: "phone_code" }]],
  ])("fails safely when no supported first factor exists: %s", async (_label, factors) => {
    const session = makeSession({
      start: async () => ({ status: "needs_first_factor", supportedFirstFactors: factors }),
    });
    const { flow, issue } = makeFlow(session);

    await expect(flow.begin(begin)).resolves.toEqual({
      kind: "failed",
      failure: "factor_unavailable",
    });
    expect(session.getToken).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it("fails safely without a current session or with a mismatched session", async () => {
    const missingSession = createAdultReverificationFlow({
      getContext: () => context,
      getSession: () => null,
      issue: async () => ({ ok: true, recentAuthProof: proof }),
    });
    await expect(missingSession.begin(begin)).resolves.toEqual({
      kind: "failed",
      failure: "session_missing",
    });

    const session = makeSession({ id: "sess_other" });
    const mismatched = createAdultReverificationFlow({
      getContext: () => context,
      getSession: () => session.value,
      issue: async () => ({ ok: true, recentAuthProof: proof }),
    });
    await expect(mismatched.begin(begin)).resolves.toEqual({
      kind: "failed",
      failure: "session_missing",
    });
    expect(session.start).not.toHaveBeenCalled();
  });

  it.each([
    ["consent", begin, { userId: "user_other", sessionId: "sess_other" }],
    ["chapter deletion", deleteChapter, { ...context, sessionId: "sess_other" }],
  ] as const)(
    "refuses %s if the session changes during the factor attempt",
    async (_label, command, nextContext) => {
      const factorResult = deferred<ClerkSessionVerification>();
      const session = makeSession({
        start: async () => passwordChallenge,
        attempt: () => factorResult.promise,
      });
      const { flow, issue, setContext, session: active } = makeFlow(session);
      await flow.begin(command);

      const pending = flow.submit({ kind: "password", password: "synthetic-password" });
      expect(session.attempt).toHaveBeenCalledTimes(1);
      setContext(nextContext);
      factorResult.resolve({ status: "complete" });
      await expect(pending).resolves.toEqual({
        kind: "failed",
        failure: "session_changed",
      });
      expect(active.getToken).not.toHaveBeenCalled();
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it.each([begin, deleteChapter, deleteProfile])(
    "treats a cancelled $action challenge as stale",
    async (command) => {
      const session = makeSession({ start: async () => passwordChallenge });
      const { flow, issue } = makeFlow(session);
      await flow.begin(command);
      flow.cancel();

      await expect(
        flow.submit({ kind: "password", password: "synthetic-password" }),
      ).resolves.toEqual({
        kind: "failed",
        failure: "challenge_stale",
      });
      expect(session.attempt).not.toHaveBeenCalled();
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it("deduplicates concurrent presses into one verification flow", async () => {
    const session = makeSession({ start: async () => passwordChallenge });
    const { flow } = makeFlow(session);
    expect((await flow.begin(begin)).kind).toBe("challenge");
    await expect(flow.begin(begin)).resolves.toEqual({ kind: "failed", failure: "busy" });
    expect(session.start).toHaveBeenCalledTimes(1);
  });

  it("ignores a duplicate factor submission", async () => {
    const attemptResult = deferred<ClerkSessionVerification>();
    const session = makeSession({
      start: async () => passwordChallenge,
      attempt: () => attemptResult.promise,
    });
    const { flow } = makeFlow(session);
    await flow.begin(begin);

    const first = flow.submit({ kind: "password", password: "synthetic-password" });
    await expect(
      flow.submit({ kind: "password", password: "synthetic-password" }),
    ).resolves.toEqual({
      kind: "failed",
      failure: "challenge_stale",
    });
    expect(session.attempt).toHaveBeenCalledTimes(1);
    attemptResult.resolve({ status: "complete" });
    await expect(first).resolves.toMatchObject({ kind: "complete" });
  });

  it("cancels an in-flight issuer request and discards its late proof", async () => {
    const pendingIssue = deferred<IssuerResult>();
    let signal: AbortSignal | undefined;
    const issue = vi.fn((_command: ReverificationCommand, _token: string, next: AbortSignal) => {
      signal = next;
      return pendingIssue.promise;
    });
    const { flow } = makeFlow(makeSession(), issue);

    const pending = flow.begin(begin);
    await until(() => issue.mock.calls.length === 1);
    flow.cancel();
    expect(signal?.aborted).toBe(true);
    pendingIssue.resolve({ ok: true, recentAuthProof: proof });

    await expect(pending).resolves.toEqual({ kind: "failed", failure: "cancelled" });
  });

  it("cancels a pending Clerk challenge without issuing a proof", async () => {
    const pendingStart = deferred<ClerkSessionVerification>();
    const session = makeSession({ start: () => pendingStart.promise });
    const { flow, issue } = makeFlow(session);

    const pending = flow.begin(begin);
    flow.cancel();
    pendingStart.resolve({ status: "complete" });
    await expect(pending).resolves.toEqual({ kind: "failed", failure: "cancelled" });
    expect(issue).not.toHaveBeenCalled();
  });

  it("retries once with a refreshed token after a session-rejected issuance", async () => {
    const session = makeSession({
      getToken: vi
        .fn<() => Promise<string | null>>()
        .mockResolvedValueOnce("token-one")
        .mockResolvedValueOnce("token-two"),
    });
    const issue = vi
      .fn(
        async (
          _command: ReverificationCommand,
          _token: string,
          _signal: AbortSignal,
        ): Promise<IssuerResult> => ({ ok: false, failure: "session_rejected" }),
      )
      .mockResolvedValueOnce({ ok: false, failure: "session_rejected" })
      .mockResolvedValueOnce({ ok: true, recentAuthProof: proof });
    const { flow } = makeFlow(session, issue);

    await expect(flow.begin(begin)).resolves.toEqual({
      kind: "complete",
      recentAuthProof: proof,
    });
    expect(session.getToken).toHaveBeenCalledTimes(2);
    expect(issue).toHaveBeenCalledTimes(2);
    expect(issue.mock.calls[1]?.[1]).toBe("token-two");
  });

  it("denies after a second session rejection", async () => {
    const issue = vi
      .fn(
        async (
          _command: ReverificationCommand,
          _token: string,
          _signal: AbortSignal,
        ): Promise<IssuerResult> => ({ ok: false, failure: "session_rejected" }),
      )
      .mockResolvedValue({ ok: false, failure: "session_rejected" });
    const { flow } = makeFlow(makeSession(), issue);
    await expect(flow.begin(begin)).resolves.toEqual({
      kind: "failed",
      failure: "session_rejected",
    });
    expect(issue).toHaveBeenCalledTimes(2);
  });

  it("carries a rate-limit retry window back to the caller", async () => {
    const issue = vi
      .fn(
        async (
          _command: ReverificationCommand,
          _token: string,
          _signal: AbortSignal,
        ): Promise<IssuerResult> => ({
          ok: false,
          failure: "rate_limited",
          retryAfterSeconds: 33,
        }),
      )
      .mockResolvedValue({ ok: false, failure: "rate_limited", retryAfterSeconds: 33 });
    const { flow } = makeFlow(makeSession(), issue);
    await expect(flow.begin(begin)).resolves.toEqual({
      kind: "failed",
      failure: "rate_limited",
      retryAfterSeconds: 33,
    });
  });

  it.each([
    ["wrong password", "form_password_incorrect", "invalid_factor"],
    ["wrong code", "form_code_incorrect", "invalid_factor"],
    ["expired challenge", "verification_expired", "challenge_expired"],
    ["stale challenge", "session_reverification_required", "challenge_stale"],
    ["provider detail", "synthetic_private_code", "verification_failed"],
  ])("maps a Clerk %s failure without leaking detail", async (_label, code, failure) => {
    const session = makeSession({
      start: async () => passwordChallenge,
      attempt: async () => {
        throw Object.assign(new Error("synthetic private Clerk detail"), {
          errors: [{ code, message: "private provider message" }],
        });
      },
    });
    const { flow, issue } = makeFlow(session);
    await flow.begin(begin);
    const result = await flow.submit({ kind: "password", password: "synthetic-password" });
    expect(result).toEqual({ kind: "failed", failure });
    expect(JSON.stringify(result)).not.toMatch(/private provider message|synthetic_private_code/);
    expect(issue).not.toHaveBeenCalled();
  });

  it("fails safely when a second factor is still outstanding", async () => {
    const session = makeSession({
      start: async () => passwordChallenge,
      attempt: async () => ({ status: "needs_second_factor" }),
    });
    const { flow } = makeFlow(session);
    await flow.begin(begin);
    await expect(
      flow.submit({ kind: "password", password: "synthetic-password" }),
    ).resolves.toEqual({
      kind: "failed",
      failure: "factor_unavailable",
    });
  });

  it.each([begin, deleteProfile])(
    "refuses an incomplete $action factor attempt",
    async (command) => {
      const session = makeSession({
        start: async () => passwordChallenge,
        attempt: async () => passwordChallenge,
      });
      const { flow, issue } = makeFlow(session);
      await flow.begin(command);
      await expect(
        flow.submit({ kind: "password", password: "synthetic-password" }),
      ).resolves.toEqual({
        kind: "failed",
        failure: "verification_failed",
      });
      expect(issue).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["wrong input kind", { kind: "email_code", code: "123456" }],
    ["empty password", { kind: "password", password: "" }],
    ["bad code format", { kind: "password", password: "x".repeat(1_025) }],
  ] as const)("refuses an invalid factor input: %s", async (_label, input) => {
    const session = makeSession({ start: async () => passwordChallenge });
    const { flow } = makeFlow(session);
    await flow.begin(begin);
    const result = await flow.submit(input);
    expect(result.kind).toBe("failed");
    expect(session.attempt).not.toHaveBeenCalled();
  });

  it("returns a stable redacted message for every failure", () => {
    const failures: ReverificationFailureCode[] = [
      "busy",
      "cancelled",
      "session_missing",
      "session_rejected",
      "session_changed",
      "factor_unavailable",
      "challenge_stale",
      "challenge_expired",
      "invalid_factor",
      "verification_failed",
      "invalid_request",
      "disabled",
      "rate_limited",
      "unavailable",
      "network_error",
      "malformed_response",
    ];
    for (const failure of failures) {
      const message = reverificationFailureMessage(failure);
      expect(message.length).toBeGreaterThan(10);
      expect(message).not.toMatch(
        /user_|sess_|token|proof|synthetic|private|family_|profile_|child|name/i,
      );
    }
  });
});

describe("activation recovery", () => {
  const status: ActivationStatusArgs = activationStatusArgs(activationPayload);

  it("uses only the content-free status key and never retransmits the name", async () => {
    const readStatus = vi.fn(async () => ({ profileId }));
    const result = await recoverCommittedActivation({
      error: new Error("synthetic connection dropped"),
      command: activationPayload,
      readStatus,
    });

    expect(result).toEqual({ kind: "recovered", profileId });
    expect(readStatus).toHaveBeenCalledTimes(1);
    expect(readStatus).toHaveBeenCalledWith(status);
    expect(Object.keys(status).sort()).toEqual([
      "expectedVersion",
      "familyId",
      "grantId",
      "requestId",
    ]);
    expect(JSON.stringify(readStatus.mock.calls)).not.toContain(activationPayload.displayName);
  });

  it("reports a missing commit without inventing a profile", async () => {
    const readStatus = vi.fn(async () => null);
    await expect(
      recoverCommittedActivation({
        error: new Error("synthetic connection dropped"),
        command: activationPayload,
        readStatus,
      }),
    ).resolves.toEqual({ kind: "not_committed" });
  });

  it("keeps the original failure when the status lookup is unavailable", async () => {
    const readStatus = vi.fn(async () => {
      throw new Error("synthetic status unavailable");
    });
    await expect(
      recoverCommittedActivation({
        error: new Error("synthetic connection dropped"),
        command: activationPayload,
        readStatus,
      }),
    ).resolves.toEqual({ kind: "unavailable" });
  });

  it.each([
    "profile_display_name_invalid",
    "profile_activation_request_conflict",
    "profile_activation_already_completed",
    "provisional_slot_unavailable",
    "recent_authentication_required",
  ])("skips recovery for the definite %s denial", async (code) => {
    const readStatus = vi.fn(async () => ({ profileId }));
    await expect(
      recoverCommittedActivation({
        error: new ConvexError({ code }),
        command: activationPayload,
        readStatus,
      }),
    ).resolves.toEqual({ kind: "not_applicable" });
    expect(readStatus).not.toHaveBeenCalled();
  });

  it("recovers after an ambiguous allowlisted or transport failure", async () => {
    const readStatus = vi.fn(async () => ({ profileId }));
    await expect(
      recoverCommittedActivation({
        error: new ConvexError({ code: "unavailable" }),
        command: activationPayload,
        readStatus,
      }),
    ).resolves.toEqual({ kind: "recovered", profileId });
    await expect(
      recoverCommittedActivation({
        error: Object.assign(new Error("lost response"), { code: "internal" }),
        command: activationPayload,
        readStatus,
      }),
    ).resolves.toEqual({ kind: "recovered", profileId });
  });

  it("classifies ambiguous failures without trusting arbitrary messages", () => {
    expect(isAmbiguousActivationError(new Error("profile_activation_already_completed"))).toBe(
      true,
    );
    expect(
      isAmbiguousActivationError(new ConvexError({ code: "profile_activation_already_completed" })),
    ).toBe(false);
    expect(isAmbiguousActivationError(new ConvexError({ code: "synthetic_unknown" }))).toBe(true);
    expect(isAmbiguousActivationError({})).toBe(true);
  });
});

describe("reverification source boundary", () => {
  const source = readFileSync("src/lib/adultReverification.ts", "utf8");
  const componentSource = readFileSync("src/components/profile/AdultReverification.tsx", "utf8");

  it("never persists or logs a token, proof or factor secret", () => {
    expect(source).not.toMatch(
      /AsyncStorage|SecureStore|expo-secure-store|localStorage|sessionStorage/,
    );
    expect(source).not.toMatch(/\bconsole\./);
    expect(source).not.toMatch(/storytime_reauthenticated_at/);
    expect(source).not.toMatch(/\bfva\b|\biat\b|\bexp\b/);
    expect(source).not.toMatch(/NEXT_PUBLIC_|EXPO_PUBLIC_(?!STORYTIME_API_URL)/);
    expect(componentSource).not.toMatch(
      /AsyncStorage|SecureStore|expo-secure-store|localStorage|sessionStorage/,
    );
    expect(componentSource).not.toMatch(/\bconsole\./);
    expect(componentSource).not.toMatch(/storytime_reauthenticated_at/);
  });

  it("constructs only redacted errors", () => {
    const error = new AdultReverificationError("session_changed");
    expect(error.name).toBe("AdultReverificationError");
    expect(error.code).toBe("reverification_session_changed");
    expect(error.message).not.toMatch(/user_|sess_|token|proof|synthetic/);
    expect(new AdultReverificationError("rate_limited", 42).message).toContain("42 seconds");
  });
});
