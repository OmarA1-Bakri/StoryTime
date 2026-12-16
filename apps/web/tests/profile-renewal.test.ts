import { describe, expect, it, vi } from "vitest";
import { endpoints, failure, runSetup, SetupFailure } from "../app/app/family/model";
import type { AuthorizeRecentAuth, Backend, Grant } from "../app/app/family/model";

const proofFixture = "proof_fixture";

const familyId = "family_fixture";
const profileId = "profile_fixture";
const versions = {
  noticeVersion: "2026-07-10",
  privacyPolicyVersion: "2026-07-10",
  termsVersion: "2026-07-10",
};
const verified: Grant = {
  grantId: "grant_fixture",
  version: 2,
  status: "VERIFIED",
  scopes: ["child_session"],
  expiresAt: 2_000,
  authority: { allowed: true, grantId: "grant_fixture", grantVersion: 2 },
};
const pending: Grant = {
  ...verified,
  grantId: "successor_fixture",
  version: 1,
  status: "PENDING",
  scopes: ["child_session", "chapter_capture", "private_replay"],
  expiresAt: null,
  attemptExpiresAt: 1_500,
  authority: { allowed: false, reason: "not_verified" },
};
const form = {
  operation: "profile_permissions",
  profileId,
  grantId: verified.grantId,
  expectedVersion: verified.version,
  notice: versions.noticeVersion,
  guardian: "on",
  chapter_capture: "on",
  private_replay: "on",
  confirm: "on",
};

function backend({
  current = () => verified,
  ownerFamily = familyId,
  receipt = { status: "pending", acceptedAt: 1 },
  noticeVersions = versions,
  renew = vi.fn(() => pending),
}: {
  current?: () => Grant;
  ownerFamily?: string;
  receipt?: { status: string; acceptedAt: number } | null;
  noticeVersions?: typeof versions;
  renew?: (args: Parameters<Backend>[1]) => Grant | Promise<Grant>;
} = {}) {
  const begin = vi.fn(() => pending);
  const read = vi.fn();
  const call: Backend = async (path, args) => {
    read(path, args);
    const values = {
      "profiles:listMine": () => [
        { _id: profileId, familyId: ownerFamily, displayName: "Fixture" },
      ],
      "consentOps:current": current,
      "consentOps:noticeVersions": () => noticeVersions,
      "consentOps:getCurrent": () => receipt,
      "consentOps:begin": begin,
      "consentOps:renew": renew,
    };
    const handler = values[path as keyof typeof values];
    return endpoints[path][1].parse(await handler(args));
  };
  return {
    begin,
    renew,
    read,
    submit: (
      input: unknown,
      now = 1_000,
      key = "attempt",
      authorize: AuthorizeRecentAuth | null = async () => proofFixture,
    ) =>
      runSetup(call, familyId, key, input, () => now, false, authorize ?? undefined).catch(failure),
  };
}

describe("explicit web profile permissions", () => {
  it("requires confirmation and sends only the selected purposes to the current grant", async () => {
    const { renew, submit } = backend();
    await expect(submit({ ...form, confirm: undefined })).resolves.toEqual({
      ok: false,
      reason: "confirm_supersession",
    });
    expect(renew).not.toHaveBeenCalled();
    await expect(
      submit({ ...form, displayName: "not sent", scope: "submitted_turn_processing" }),
    ).resolves.toEqual({ ok: true });
    expect(renew).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledWith({
      ...versions,
      familyId,
      profileId,
      grantId: verified.grantId,
      expectedVersion: verified.version,
      scopes: pending.scopes,
      requestId: "attempt",
      confirmSupersession: true,
      recentAuthProof: proofFixture,
    });
  });

  it.each(["submitted_turn_processing", "private_replay"])(
    "requires recording for %s",
    async (scope) => {
      const { read, submit } = backend();
      await expect(
        submit({ ...form, private_replay: undefined, chapter_capture: undefined, [scope]: "on" }),
      ).resolves.toEqual({ ok: false, reason: "invalid" });
      expect(read).not.toHaveBeenCalled();
    },
  );

  it("rejects reordered identical scopes, stale versions, and a profile in a different family", async () => {
    const same = backend({
      current: () => ({ ...verified, scopes: [...pending.scopes].reverse() }),
    });
    await expect(same.submit(form)).resolves.toEqual({ ok: false, reason: "stale" });
    await expect(same.submit({ ...form, expectedVersion: 1 })).resolves.toEqual({
      ok: false,
      reason: "stale",
    });
    expect(same.renew).not.toHaveBeenCalled();
    const other = backend({ ownerFamily: "other_family" });
    await expect(other.submit(form)).resolves.toEqual({ ok: false, reason: "denied" });
    expect(other.read.mock.calls).toEqual([["profiles:listMine", {}]]);
  });

  it("requires the current notice receipt and maps a redacted provider failure", async () => {
    for (const fixture of [
      backend({ receipt: null }),
      backend({ noticeVersions: { ...versions, termsVersion: "other" } }),
    ]) {
      await expect(fixture.submit(form)).resolves.toEqual({ ok: false, reason: "stale" });
      expect(fixture.renew).not.toHaveBeenCalled();
    }
    const { submit } = backend({
      renew: () => {
        throw new SetupFailure("provider");
      },
    });
    await expect(submit(form)).resolves.toEqual({ ok: false, reason: "provider" });
  });

  it("starts profile verification with begin when there is no predecessor", async () => {
    const { begin, renew, submit } = backend({
      current: () => ({
        ...pending,
        status: "NOT_STARTED",
        grantId: null,
        version: null,
        scopes: [],
      }),
    });
    const proposal = {
      ...form,
      grantId: undefined,
      expectedVersion: undefined,
      private_replay: undefined,
      submitted_turn_processing: "on",
      confirm: undefined,
    };
    await expect(submit(proposal)).resolves.toEqual({ ok: true });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(begin).toHaveBeenCalledWith({
      ...versions,
      familyId,
      profileId,
      requestId: "attempt",
      scopes: ["child_session", "chapter_capture", "submitted_turn_processing"],
      recentAuthProof: proofFixture,
    });
    expect(renew).not.toHaveBeenCalled();
  });

  it("allows an unchanged scope renewal when the policy is obsolete", async () => {
    const { renew, submit } = backend({
      current: () => ({ ...verified, authority: { allowed: false, reason: "policy_changed" } }),
    });
    await expect(
      submit({
        ...form,
        chapter_capture: undefined,
        private_replay: undefined,
        confirm: undefined,
      }),
    ).resolves.toEqual({ ok: true });
    expect(renew).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: ["child_session"], confirmSupersession: false }),
    );
  });

  it.each([pending, verified])(
    "retries $status at exact expiry and blocks a live unchanged attempt",
    async (current) => {
      const { renew, submit } = backend({ current: () => current });
      const expires =
        (current.status === "PENDING" ? current.attemptExpiresAt : current.expiresAt) ?? 0;
      const proposal = {
        ...form,
        grantId: current.grantId,
        expectedVersion: current.version,
        chapter_capture: current.status === "PENDING" ? "on" : undefined,
        private_replay: current.status === "PENDING" ? "on" : undefined,
        confirm: undefined,
      };
      await expect(submit(proposal, expires - 1)).resolves.toEqual({ ok: false, reason: "stale" });
      await expect(submit(proposal, expires, "fresh_attempt")).resolves.toEqual({ ok: true });
      expect(renew).toHaveBeenCalledTimes(1);
      expect(renew).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: "fresh_attempt", confirmSupersession: false }),
      );
    },
  );

  it("blocks a duplicate post-commit submit and a new request during pending verification", async () => {
    let current = verified;
    const renew = vi.fn(() => (current = pending));
    const { submit } = backend({ current: () => current, renew });
    await expect(submit(form)).resolves.toEqual({ ok: true });
    await expect(submit(form)).resolves.toEqual({ ok: false, reason: "stale" });
    await expect(
      submit(
        { ...form, grantId: pending.grantId, expectedVersion: pending.version },
        1_001,
        "new_attempt",
      ),
    ).resolves.toEqual({ ok: false, reason: "stale" });
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the web action has no server proof issuer", async () => {
    const { begin, renew, submit } = backend();
    await expect(submit(form, 1_000, "attempt", null)).resolves.toEqual({
      ok: false,
      reason: "recent_auth",
    });
    expect(begin).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
  });
});
