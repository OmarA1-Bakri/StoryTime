import { describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  ISSUED_AT,
  OWNER_ID,
  STRANGER_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type LegacyHandler<Args> = {
  isInternal?: boolean;
  isPublic?: boolean;
  isQuery?: boolean;
  isMutation?: boolean;
  _handler: (ctx: TestContext, args: Args) => Promise<unknown>;
};

const { listForUser, addMeter } = await vi.importActual<{
  listForUser: LegacyHandler<{ userId: string }>;
  addMeter: LegacyHandler<{ userId: string; type: string; quantity: number }>;
}>("../../../convex/metering");

describe.each([
  {
    name: "listForUser",
    handler: listForUser,
    kind: "isQuery",
    invoke: (ctx: TestContext) => listForUser._handler(ctx, { userId: OWNER_ID }),
  },
  {
    name: "addMeter",
    handler: addMeter,
    kind: "isMutation",
    invoke: (ctx: TestContext) =>
      addMeter._handler(ctx, { userId: OWNER_ID, type: "story", quantity: 1 }),
  },
] as const)("retired metering $name", ({ handler, kind, invoke }) => {
  it("is absent from the public API", () => {
    expect(handler.isInternal).toBe(true);
    expect(handler.isPublic).toBeUndefined();
    expect(handler[kind]).toBe(true);
  });

  it.each([
    ["the ledger owner", OWNER_ID],
    ["an unrelated adult", STRANGER_ID],
    ["an anonymous caller", null],
  ] as const)("rejects stale invocations from %s before database access", async (_, actor) => {
    const fixture = createInvitationFixture({
      usageLedger: [
        {
          _id: "existing-meter",
          userId: OWNER_ID,
          type: "story",
          quantity: 2,
          createdAt: ISSUED_AT,
        },
      ],
    });
    const before = fixture.snapshot();
    const query = vi.spyOn(fixture.db, "query").mockImplementation(() => {
      throw new Error("Retired metering attempted a database query");
    });
    const insert = vi
      .spyOn(fixture.db, "insert")
      .mockRejectedValue(new Error("Retired metering attempted a database insert"));

    await expect(invoke(fixture.asAdult(actor))).rejects.toMatchObject({
      code: "legacy_metering_disabled",
    });
    expect(query).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(fixture.db.calls).toEqual({
      get: [],
      take: [],
      insert: [],
      patch: [],
      replace: [],
      delete: [],
    });
    expect(fixture.snapshot()).toEqual(before);
  });
});
