import { ConvexError, convexToJson } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "../../../convex/lib/errors";
import {
  createInvitationFixture,
  INVITED_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  STRANGER_ID,
  type Fixture,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type ResponseMutation = {
  _handler: (ctx: TestContext, args: { token: string }) => Promise<unknown>;
  invokeMutation: (args: string) => Promise<string>;
};

const { acceptInvitation, acceptInvite, declineInvitation, declineInvite } = await vi.importActual<{
  acceptInvitation: ResponseMutation;
  acceptInvite: ResponseMutation;
  declineInvitation: ResponseMutation;
  declineInvite: ResponseMutation;
}>("../../../convex/invitations");
const legacy = await vi.importActual<{ acceptInvite: ResponseMutation }>(
  "../../../convex/profileInvites",
);
const { createInvitationForProfile } = await vi.importActual<{
  createInvitationForProfile: (
    ctx: TestContext,
    args: { profileId: string; invitedUserId: string },
    options: { recentAuthenticationVerified: boolean },
  ) => Promise<{ invitationId: string; token: string; expiresAt: number }>;
}>("../../../convex/lib/invitations");

async function issue(fixture: Fixture) {
  return fixture.runMutation(() =>
    createInvitationForProfile(
      fixture.asAdult(OWNER_ID),
      { profileId: PROFILE_ID, invitedUserId: INVITED_ID },
      { recentAuthenticationVerified: true },
    ),
  );
}

function respond(fixture: Fixture, mutation: ResponseMutation, token: string, actor = INVITED_ID) {
  return fixture.runMutation(() => mutation._handler(fixture.asAdult(actor), { token }));
}

async function rejection(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("Expected the invitation mutation to fail");
}

function publicData(error: unknown) {
  expect(error).toBeInstanceOf(ConvexError);
  expect(error).not.toBeInstanceOf(DomainError);
  if (!(error instanceof ConvexError)) throw error;
  return convexToJson(error.data);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(ISSUED_AT);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network disabled")));
  vi.spyOn(crypto, "getRandomValues").mockImplementation((bytes) => {
    if (bytes instanceof Uint8Array) bytes.fill(7);
    return bytes;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("public invitation response denials", () => {
  it("registers the same protected response handlers for short and legacy aliases", () => {
    expect(acceptInvite).toBe(acceptInvitation);
    expect(legacy.acceptInvite).toBe(acceptInvitation);
    expect(declineInvite).toBe(declineInvitation);
  });

  it.each([
    ["accept", acceptInvitation],
    ["decline", declineInvitation],
    ["legacy accept", legacy.acceptInvite],
  ] as const)("keeps %s expiry private to the bound adult", async (_name, mutation) => {
    const fixture = createInvitationFixture();
    const issued = await issue(fixture);
    vi.setSystemTime(issued.expiresAt);
    const before = fixture.snapshot();

    const wrongRecipient = await rejection(respond(fixture, mutation, issued.token, STRANGER_ID));
    const nonexistent = await rejection(respond(fixture, mutation, "b".repeat(64), STRANGER_ID));
    const malformed = await rejection(respond(fixture, mutation, "malformed", STRANGER_ID));
    const expired = await rejection(respond(fixture, mutation, issued.token));

    expect(publicData(wrongRecipient)).toStrictEqual({ code: "invitation_unavailable" });
    expect(publicData(nonexistent)).toStrictEqual(publicData(wrongRecipient));
    expect(publicData(malformed)).toStrictEqual(publicData(wrongRecipient));
    expect(String(nonexistent)).toBe(String(wrongRecipient));
    expect(String(malformed)).toBe(String(wrongRecipient));
    expect(publicData(expired)).toStrictEqual({ code: "invitation_expired" });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("serializes only the safe code through the Convex SDK mutation entry point", async () => {
    vi.stubGlobal("Convex", {
      asyncSyscall: async (operation: string) => {
        expect(operation).toBe("1.0/getUserIdentity");
        return "null";
      },
    });
    const failure = await rejection(
      acceptInvitation.invokeMutation(JSON.stringify([{ token: "a".repeat(64) }])),
    );
    expect(failure).toBeInstanceOf(ConvexError);
    expect(failure).toMatchObject({ data: '{"code":"invitation_denied"}' });
    expect(String(failure)).not.toContain("Adult authentication is required");
  });

  it("rolls back acceptance on an opaque failure and accepts on retry", async () => {
    const fixture = createInvitationFixture();
    const issued = await issue(fixture);
    const before = fixture.snapshot();
    const insert = fixture.db.insert;
    const fault = vi.spyOn(fixture.db, "insert").mockImplementation((table, value) => {
      if (table === "auditLogs") {
        return Promise.reject(new ConvexError({ code: "invitation_expired", token: issued.token }));
      }
      return insert(table, value);
    });

    const failure = await rejection(respond(fixture, acceptInvitation, issued.token));
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(ConvexError);
    expect(failure).not.toHaveProperty("data");
    expect(String(failure)).not.toContain(issued.token);
    expect(fixture.snapshot()).toEqual(before);
    fault.mockRestore();

    await expect(respond(fixture, acceptInvitation, issued.token)).resolves.toMatchObject({
      invitationId: issued.invitationId,
      status: "accepted",
      membershipId: expect.any(String),
      assignmentId: expect.any(String),
    });
    expect(publicData(await rejection(respond(fixture, acceptInvite, issued.token)))).toStrictEqual(
      {
        code: "invitation_unavailable",
      },
    );
  });
});
