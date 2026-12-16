import { describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  OWNER_ID,
  PROFILE_ID,
  STRANGER_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: convex.internalMutationGeneric, mutation: convex.mutationGeneric };
});

const { startAdventure } = await vi.importActual<{
  startAdventure: {
    isInternal?: boolean;
    isPublic?: boolean;
    _handler: (
      ctx: TestContext,
      args: { profileId: string; campaignTitle: string },
    ) => Promise<never>;
  };
}>("../../../convex/sessionOps");

describe("retired legacy adventure creation", () => {
  it("removes startAdventure from the public API", () => {
    expect(startAdventure.isInternal).toBe(true);
    expect(startAdventure.isPublic).toBeUndefined();
  });

  it.each([
    ["owner with credits", OWNER_ID, 2],
    ["owner without a plan", OWNER_ID, null],
    ["owner without credits", OWNER_ID, 0],
    ["unrelated adult", STRANGER_ID, 2],
    ["anonymous caller", null, 2],
  ] as const)("denies direct calls from an %s without changing data", async (_, actor, credits) => {
    const { asAdult, snapshot } = createInvitationFixture({
      campaigns: [{ _id: "existing-campaign" }],
      sessions: [{ _id: "existing-session" }],
      entitlements:
        credits === null
          ? []
          : [{ _id: "plan", userId: OWNER_ID, active: true, remainingAdventureCredits: credits }],
    });
    const before = snapshot();
    await expect(
      startAdventure._handler(asAdult(actor), { profileId: PROFILE_ID, campaignTitle: "Test" }),
    ).rejects.toMatchObject({ code: "legacy_adventure_disabled" });
    expect(snapshot()).toEqual(before);
  });
});
