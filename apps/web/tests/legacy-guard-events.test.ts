import { describe, expect, it, vi } from "vitest";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

type LegacyContext = {
  auth: { getUserIdentity: () => Promise<{ subject: string } | null> };
  readonly db: never;
};

type LegacyHandler<Args> = {
  isInternal?: boolean;
  isPublic?: boolean;
  isQuery?: boolean;
  isMutation?: boolean;
  _handler: (ctx: LegacyContext, args: Args) => Promise<unknown>;
};

const { listForSession, addGuardEvent } = await vi.importActual<{
  listForSession: LegacyHandler<{ sessionId: string }>;
  addGuardEvent: LegacyHandler<{
    sessionId: string;
    userId: string;
    profileId: string;
    type: string;
    severity: "high";
    action: "blocked";
    reason: string;
  }>;
}>("../../../convex/guardEvents");

describe.each([
  {
    handler: listForSession,
    name: "listForSession",
    kind: "isQuery",
    invoke: (ctx: LegacyContext) =>
      listForSession._handler(ctx, { sessionId: "synthetic-session" }),
  },
  {
    handler: addGuardEvent,
    name: "addGuardEvent",
    kind: "isMutation",
    invoke: (ctx: LegacyContext) =>
      addGuardEvent._handler(ctx, {
        sessionId: "synthetic-session",
        userId: "synthetic-owner",
        profileId: "synthetic-profile",
        type: "synthetic-caller-type",
        severity: "high",
        action: "blocked",
        reason: "synthetic-private-reason",
      }),
  },
] as const)("retired guardEvents $name", ({ handler, kind, invoke }) => {
  it("registers an internal function only", () => {
    expect(handler.isInternal).toBe(true);
    expect(handler.isPublic).toBeUndefined();
    expect(handler[kind]).toBe(true);
  });

  it.each([
    ["the session owner", { subject: "synthetic-owner" }],
    ["an unrelated adult", { subject: "synthetic-stranger" }],
    ["an anonymous caller", null],
  ] as const)(
    "rejects stale invocations from %s without storage or log access",
    async (_, actor) => {
      const readDatabase = vi.fn((): never => {
        throw new Error("Retired safety function accessed the database");
      });
      const ctx = {
        auth: { getUserIdentity: async () => actor },
        get db() {
          return readDatabase();
        },
      };
      const logs = (["debug", "error", "info", "log", "warn"] as const).map((level) =>
        vi.spyOn(console, level).mockImplementation(() => {}),
      );

      try {
        await expect(invoke(ctx)).rejects.toMatchObject({
          code: "legacy_safety_disabled",
          message: "Legacy safety operations are disabled",
        });
        expect(readDatabase).not.toHaveBeenCalled();
        for (const log of logs) expect(log).not.toHaveBeenCalled();
      } finally {
        for (const log of logs) log.mockRestore();
      }
    },
  );
});
