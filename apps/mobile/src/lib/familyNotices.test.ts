import { describe, expect, it, vi } from "vitest";
import { createNoticeSubmission, readNoticeReview, type NoticeVersions } from "./familyNotices";

const versions: NoticeVersions = {
  noticeVersion: "2026-07-10",
  termsVersion: "2026-07-10",
  privacyPolicyVersion: "2026-07-10",
};

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

describe("family notice review", () => {
  it("waits for both queries before offering acceptance", () => {
    const readReceipt = vi.fn(() => undefined);
    expect(readNoticeReview(() => undefined, readReceipt)).toEqual({ status: "loading" });
    expect(readReceipt).not.toHaveBeenCalled();
    expect(readNoticeReview(() => versions, readReceipt)).toEqual({ status: "loading" });
    expect(
      readNoticeReview(
        () => versions,
        () => null,
      ),
    ).toEqual({ status: "review", versions });
  });

  it("resumes a pending receipt as a saved review", () => {
    expect(
      readNoticeReview(
        () => versions,
        () => ({ status: "pending", acceptedAt: 100 }),
      ),
    ).toEqual({ status: "received", versions });
  });

  it("shows a safe read error and recovers when retried", () => {
    const readReceipt = vi
      .fn<() => null>()
      .mockImplementationOnce(() => {
        throw new Error("synthetic private server detail");
      })
      .mockReturnValue(null);
    expect(readNoticeReview(() => versions, readReceipt)).toEqual({ status: "error" });
    expect(readNoticeReview(() => versions, readReceipt)).toEqual({ status: "review", versions });
  });

  it.each(["noticeVersion", "termsVersion", "privacyPolicyVersion"] as const)(
    "requires an update when %s changes, even with a saved receipt",
    (field) => {
      const readReceipt = vi.fn(() => ({ status: "pending" as const, acceptedAt: 100 }));
      expect(readNoticeReview(() => versions, readReceipt)).toEqual({
        status: "received",
        versions,
      });
      readReceipt.mockClear();
      const updated = { ...versions, [field]: "2026-07-11" };
      expect(readNoticeReview(() => updated, readReceipt)).toEqual({
        status: "update_required",
        versions: updated,
      });
      expect(readReceipt).not.toHaveBeenCalled();
    },
  );
});

describe("family notice submission", () => {
  it("saves the reviewed versions only once while the request is pending", async () => {
    const operation = deferred();
    const accept = vi.fn(() => operation.promise);
    const submission = createNoticeSubmission();
    const first = submission.submit(versions, accept);
    await expect(submission.submit(versions, accept)).resolves.toBe("ignored");
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledWith({
      ...versions,
      acceptedRecordingNotice: true,
      acceptedAiProcessingNotice: true,
      acceptedDeletionNotice: true,
    });
    operation.resolve();
    await expect(first).resolves.toBe("saved");
  });

  it("allows retry after a rejected save", async () => {
    const operation = deferred();
    const accept = vi.fn().mockReturnValueOnce(operation.promise).mockResolvedValueOnce("receipt");
    const submission = createNoticeSubmission();
    const first = submission.submit(versions, accept);
    operation.reject(new Error("synthetic private server detail"));
    await expect(first).resolves.toBe("error");
    await expect(submission.submit(versions, accept)).resolves.toBe("saved");
    expect(accept).toHaveBeenCalledTimes(2);
  });

  it.each(["resolve", "reject"] as const)(
    "ignores an old save that settles with %s after the review or account changes",
    async (settle) => {
      const operation = deferred();
      const accept = vi.fn(() => operation.promise);
      const previous = createNoticeSubmission();
      const oldSave = previous.submit(versions, accept);
      previous.cancel();

      const current = createNoticeSubmission();
      await expect(current.submit(versions, async () => "new receipt")).resolves.toBe("saved");
      operation[settle](new Error("old request"));
      await expect(oldSave).resolves.toBe("ignored");
      await expect(previous.submit(versions, accept)).resolves.toBe("ignored");
      expect(accept).toHaveBeenCalledTimes(1);
    },
  );
});
