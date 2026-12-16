import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConsentFixture } from "./fixtures/consentDb";
import { DISABLED_ID, OWNER_ID, type TestContext } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

const versions = {
  noticeVersion: "notice-1",
  termsVersion: "terms-2",
  privacyPolicyVersion: "privacy-3",
};

const acceptance = {
  acceptedRecordingNotice: true,
  acceptedAiProcessingNotice: true,
  acceptedDeletionNotice: true,
};

const { noticeVersions, acceptCurrentNotices } = await vi.importActual<{
  noticeVersions: {
    _handler: (ctx: TestContext, args: Record<string, never>) => Promise<typeof versions>;
  };
  acceptCurrentNotices: {
    _handler: (ctx: TestContext, args: typeof versions & typeof acceptance) => Promise<string>;
  };
}>("../../../convex/consentOps");

describe("adult notice version discovery", () => {
  beforeEach(() => {
    vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", versions.noticeVersion);
    vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", versions.termsVersion);
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", versions.privacyPolicyVersion);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("returns exactly the configured versions to an authenticated adult without writes", async () => {
    const fixture = createConsentFixture({ noticeAcceptances: [], consentGrants: [] });
    const before = fixture.snapshot();

    await expect(noticeVersions._handler(fixture.asAdult(OWNER_ID), {})).resolves.toStrictEqual(
      versions,
    );
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([
    [null, "authentication_required"],
    ["unregistered-adult", "adult_not_registered"],
    [DISABLED_ID, "adult_not_registered"],
  ])("denies actor %s without exposing versions", async (adult, code) => {
    const fixture = createConsentFixture();
    await expect(noticeVersions._handler(fixture.asAdult(adult), {})).rejects.toMatchObject({
      code,
    });
  });

  it.each([
    ["STORYTIME_CONSENT_NOTICE_VERSION", ""],
    ["STORYTIME_CONSENT_TERMS_VERSION", " terms-2"],
    ["STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-3 "],
  ])("rejects malformed setting %s without writes", async (setting, value) => {
    const fixture = createConsentFixture();
    const before = fixture.snapshot();
    vi.stubEnv(setting, value);

    await expect(noticeVersions._handler(fixture.asAdult(OWNER_ID), {})).rejects.toMatchObject({
      code: "consent_notice_stale",
    });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rejects a stale submission after rotation and stores a receipt for refreshed versions", async () => {
    const fixture = createConsentFixture({ noticeAcceptances: [], consentGrants: [] });
    const adult = fixture.asAdult(OWNER_ID);
    const original = await noticeVersions._handler(adult, {});
    const before = fixture.snapshot();
    vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-4");

    await expect(
      fixture.runMutation(() =>
        acceptCurrentNotices._handler(adult, { ...original, ...acceptance }),
      ),
    ).rejects.toMatchObject({ code: "consent_notice_stale" });
    expect(fixture.snapshot()).toEqual(before);
    expect(fixture.db.calls.insert).toEqual([]);

    const refreshed = await noticeVersions._handler(adult, {});
    expect(refreshed).toEqual({ ...versions, privacyPolicyVersion: "privacy-4" });
    await fixture.runMutation(() =>
      acceptCurrentNotices._handler(adult, { ...refreshed, ...acceptance }),
    );
    expect(fixture.tables.noticeAcceptances).toEqual([
      expect.objectContaining({ userId: OWNER_ID, ...refreshed }),
    ]);
    expect(fixture.tables.consentGrants).toEqual([]);
  });
});
