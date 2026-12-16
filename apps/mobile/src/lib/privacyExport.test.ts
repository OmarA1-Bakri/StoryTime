import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import { AdultReverificationError } from "./adultReverification";
import {
  forgetPrivacyExport,
  isPrivacyExportEnabled,
  pendingPrivacyExport,
  readPrivacyExportStatus,
  rememberPrivacyExport,
  retrievePrivacyExport,
  submitPrivacyExport,
  type PrivacyExportTarget,
} from "./privacyExport";
import type { FamilyId } from "./profileSetup";

const target: PrivacyExportTarget = {
  familyId: "family_fixture" as FamilyId,
  requestId: "69c4702a-a80b-4924-abcc-3054edad4c13",
};
const receipt = { requestId: target.requestId, status: "queued", updatedAt: 100 };
const proof = "synthetic_adult_proof";

function requestFixture() {
  return {
    target,
    verify: vi.fn((_command, send: (value: string) => Promise<unknown>) => send(proof)),
    send: vi.fn().mockResolvedValue(receipt),
    isActive: () => true,
  };
}

describe("native privacy export contract", () => {
  it("enables requests only in explicit development and test builds", () => {
    expect(
      ["development", "test", undefined, "staging", "production"].map(isPrivacyExportEnabled),
    ).toEqual([true, true, false, false, false]);
  });

  it("decodes strict receipts and suppresses malformed data in errors", () => {
    expect(readPrivacyExportStatus(undefined)).toBeUndefined();
    expect(readPrivacyExportStatus(null)).toBeNull();
    expect(readPrivacyExportStatus(receipt)).toEqual(receipt);
    expect(() => readPrivacyExportStatus({ ...receipt, status: "external_value" })).toThrow(
      /^Invalid privacy export status$/,
    );
    expect(() => readPrivacyExportStatus({ ...receipt, archive: {} })).toThrow(
      /^Invalid privacy export status$/,
    );
  });

  it("binds adult proof to the exact family and UUID", async () => {
    const input = requestFixture();
    await expect(submitPrivacyExport(input)).resolves.toEqual({ kind: "accepted" });
    expect(input.verify).toHaveBeenCalledWith(
      { action: "privacyExport:request", payload: target },
      expect.any(Function),
    );
    expect(input.send).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledWith({ ...target, recentAuthProof: proof });
  });

  it("rejects invalid action input before verification", async () => {
    const input = requestFixture();
    input.target = { ...target, requestId: "invalid" };
    await expect(submitPrivacyExport(input)).resolves.toMatchObject({ kind: "retry" });
    expect(input.verify).not.toHaveBeenCalled();
    expect(input.send).not.toHaveBeenCalled();
  });

  it("keeps denial, cancellation, and lost acknowledgements distinct", async () => {
    const input = requestFixture();
    input.verify.mockRejectedValueOnce(new AdultReverificationError("cancelled"));
    await expect(submitPrivacyExport(input)).resolves.toEqual({ kind: "cancelled" });
    expect(input.send).not.toHaveBeenCalled();
    input.send.mockRejectedValueOnce(new ConvexError({ code: "privacy_export_denied" }));
    await expect(submitPrivacyExport(input)).resolves.toEqual({ kind: "denied" });
    input.send.mockRejectedValueOnce(new Error("private transport detail"));
    await expect(submitPrivacyExport(input)).resolves.toEqual({
      kind: "retry",
      message:
        "StoryTime couldn’t confirm your export request. Retry to check or finish the same request.",
    });
  });

  it("treats mismatched or malformed mutation receipts as unconfirmed", async () => {
    const input = requestFixture();
    input.send.mockResolvedValueOnce({
      ...receipt,
      requestId: "8769afba-8474-49cd-9719-43ba05053587",
    });
    input.send.mockResolvedValueOnce({ ...receipt, archive: "unexpected" });
    await expect(submitPrivacyExport(input)).resolves.toMatchObject({ kind: "retry" });
    await expect(submitPrivacyExport(input)).resolves.toMatchObject({ kind: "retry" });
  });

  it("shows safe rate-limit guidance", async () => {
    const input = requestFixture();
    input.send.mockRejectedValueOnce(new ConvexError({ code: "privacy_export_rate_limited" }));
    await expect(submitPrivacyExport(input)).resolves.toEqual({
      kind: "retry",
      message: "Too many export requests. Try again later.",
    });
  });

  it("scopes pending UUIDs by client, account session, and family", () => {
    const client = {};
    rememberPrivacyExport(client, "session_one", target);
    expect(pendingPrivacyExport(client, "session_one", target.familyId)).toBe(target.requestId);
    expect(pendingPrivacyExport({}, "session_one", target.familyId)).toBeUndefined();
    expect(pendingPrivacyExport(client, "session_two", target.familyId)).toBeUndefined();
    expect(
      pendingPrivacyExport(client, "session_one", "another_family" as FamilyId),
    ).toBeUndefined();
    forgetPrivacyExport(client, "session_two", target);
    expect(pendingPrivacyExport(client, "session_one", target.familyId)).toBe(target.requestId);
    forgetPrivacyExport(client, "session_one", target);
    expect(pendingPrivacyExport(client, "session_one", target.familyId)).toBeUndefined();
  });
});

describe("native privacy export delivery contract", () => {
  function snapshot(requestedAt = Date.now()) {
    return {
      schemaVersion: 1,
      policy: "synthetic_v1",
      requestedAt,
      ownerMembership: { role: "owner", createdAt: 25 },
    };
  }

  it("uses the download proof and serializes only a strict validated snapshot", async () => {
    const input = requestFixture();
    const data = snapshot();
    input.send.mockResolvedValue(data);
    await expect(retrievePrivacyExport(input)).resolves.toEqual({
      kind: "preview",
      preview: { json: JSON.stringify(data, null, 2), expiresAt: data.requestedAt + 15 * 60_000 },
    });
    expect(input.verify).toHaveBeenCalledTimes(1);
    expect(input.verify).toHaveBeenCalledWith(
      { action: "privacyExportDelivery:download", payload: target },
      expect.any(Function),
    );
    expect(input.send).toHaveBeenCalledTimes(1);
    expect(input.send).toHaveBeenCalledWith({ ...target, recentAuthProof: proof });
  });

  it("rejects invalid targets before reverification", async () => {
    const input = requestFixture();
    input.target = { ...target, requestId: "invalid" };
    await expect(retrievePrivacyExport(input)).resolves.toEqual({ kind: "invalid" });
    expect(input.verify).not.toHaveBeenCalled();
    expect(input.send).not.toHaveBeenCalled();
  });

  it("rejects expired results and fails closed on extra or malformed values", async () => {
    const input = requestFixture();
    const data = snapshot();
    input.send
      .mockResolvedValueOnce(snapshot(Date.now() - 15 * 60_000))
      .mockResolvedValueOnce({ ...data, origin: "private origin" })
      .mockResolvedValueOnce({
        ...data,
        ownerMembership: { ...data.ownerMembership, id: "private" },
      })
      .mockResolvedValueOnce({ ...data, policy: "production" });
    expect(await retrievePrivacyExport(input)).toEqual({ kind: "expired" });
    for (let index = 0; index < 3; index++) {
      expect(await retrievePrivacyExport(input)).toEqual({
        kind: "retry",
        message: "StoryTime couldn’t open your export. Check your connection and try again.",
      });
    }
  });
});
