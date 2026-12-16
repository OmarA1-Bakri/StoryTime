import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canReviewContinuation,
  createContinuationRequests,
  readContinuationPreview,
} from "./chapterContinuation";

const chapterId = "source_chapter";
const requestId = "c6ff3b6f-711e-4292-a553-36c605210a26";
const preview = {
  chapterNumber: 1,
  nextChapterNumber: 2,
  title: "The forest trail",
  summary: "A new path awaits beyond the trees.",
};
const receipt = { callId: "fresh_call", chapterId: "fresh_chapter", chapterNumber: 2 };
const expectedRequest = { chapterId, requestId, expectedChapterNumber: 2 };

function setup() {
  const uuid = vi.fn(() => requestId);
  const requests = createContinuationRequests(uuid);
  const isActive = vi.fn(() => true);
  const mutate = vi.fn<(request: typeof expectedRequest) => Promise<unknown>>();
  const start = (expectedChapterNumber = 2) =>
    requests.start({ chapterId, expectedChapterNumber, isActive, mutate });
  return { start, requests, isActive, mutate, uuid };
}

afterEach(() => vi.useRealTimers());

describe("the native Vault continuation preview", () => {
  it("only offers review for READY chapters with replay permission", () => {
    const replay = { canPlay: true, durationMs: 1, captionCueCount: 0, sizeBytes: 1 };
    expect(canReviewContinuation({ status: "READY", replay })).toBe(true);
    expect(canReviewContinuation({ status: "READY", replay: { ...replay, canPlay: false } })).toBe(
      false,
    );
    expect(canReviewContinuation({ status: "PROCESSING", replay: null })).toBe(false);
    expect(canReviewContinuation({ status: "RECOVERABLE_FAILURE", replay: null })).toBe(false);
    expect(canReviewContinuation({ status: "DELETING", replay: null })).toBe(false);
  });

  it("accepts only null or a bounded preview for a later chapter", () => {
    expect(readContinuationPreview(null)).toBeNull();
    expect(readContinuationPreview(preview)).toEqual(preview);
    expect(() => readContinuationPreview({ ...preview, nextChapterNumber: 1 })).toThrow();
    expect(() => readContinuationPreview({ ...preview, nextChapterNumber: 2.5 })).toThrow();
    expect(() => readContinuationPreview({ ...preview, summary: "a".repeat(601) })).toThrow();
    expect(() => readContinuationPreview({ ...preview, recipientId: "some_adult" })).toThrow();
  });
});

describe("requesting a new family call from the Vault", () => {
  it("sends nothing until an active confirmation, then accepts the fresh call receipt", async () => {
    const { start, isActive, mutate, requests, uuid } = setup();
    isActive.mockReturnValue(false);
    expect(await start()).toEqual({ kind: "ignored" });
    expect(uuid).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();

    isActive.mockReturnValue(true);
    mutate.mockResolvedValue(receipt);
    expect(await start()).toEqual({ kind: "started" });
    expect(mutate.mock.calls).toEqual([[expectedRequest]]);
    expect(requests.pending(chapterId)).toBeUndefined();
  });

  it("suppresses duplicate confirmations while the response is pending", async () => {
    const { start, mutate } = setup();
    const response = Promise.withResolvers<unknown>();
    mutate.mockReturnValue(response.promise);
    const first = start();
    expect(await start()).toEqual({ kind: "ignored" });
    expect(mutate.mock.calls).toEqual([[expectedRequest]]);
    response.resolve(receipt);
    expect(await first).toEqual({ kind: "started" });
  });

  it("retries a lost response with the same ID and chapter number", async () => {
    const { start, mutate, requests, uuid } = setup();
    mutate
      .mockRejectedValueOnce(new Error("private transport information"))
      .mockResolvedValue(receipt);
    expect(await start()).toEqual({
      kind: "retry",
      message: "The call request couldn’t be confirmed. Retry the same request or check Calls.",
    });
    expect(requests.pending(chapterId)).toEqual(expectedRequest);
    expect(await start(3)).toEqual({ kind: "previous" });
    expect(await start()).toEqual({ kind: "started" });
    expect(mutate.mock.calls).toEqual([[expectedRequest], [expectedRequest]]);
    expect(uuid).toHaveBeenCalledTimes(1);
  });

  it("keeps the attempt available for retry when a connection never answers", async () => {
    vi.useFakeTimers();
    const { start, mutate, requests } = setup();
    const response = Promise.withResolvers<unknown>();
    mutate.mockReturnValueOnce(response.promise).mockResolvedValue(receipt);
    const first = start();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await first).toMatchObject({ kind: "retry" });
    expect(requests.pending(chapterId)).toEqual(expectedRequest);
    expect(await start()).toEqual({ kind: "started" });
    expect(mutate.mock.calls).toEqual([[expectedRequest], [expectedRequest]]);
    response.resolve(receipt);
  });

  it("ignores a late success after leaving the adult session and reconciles with the same ID", async () => {
    const { start, mutate, requests, isActive } = setup();
    const response = Promise.withResolvers<unknown>();
    mutate.mockReturnValueOnce(response.promise).mockResolvedValue(receipt);
    const first = start();
    isActive.mockReturnValue(false);
    response.resolve(receipt);
    expect(await first).toEqual({ kind: "ignored" });
    expect(requests.pending(chapterId)).toEqual(expectedRequest);
    isActive.mockReturnValue(true);
    expect(await start()).toEqual({ kind: "started" });
    expect(mutate.mock.calls).toEqual([[expectedRequest], [expectedRequest]]);
  });

  it("requires a new review after a chapter version conflict", async () => {
    const { start, mutate, requests, uuid } = setup();
    mutate
      .mockRejectedValueOnce(new ConvexError({ code: "call_version_conflict" }))
      .mockResolvedValue({
        ...receipt,
        chapterNumber: 3,
      });
    expect(await start()).toEqual({ kind: "stale" });
    expect(requests.pending(chapterId)).toBeUndefined();
    expect(uuid).toHaveBeenCalledTimes(1);

    const refreshedRequestId = "9b0ba409-4c73-4e7c-87af-f191d244f029";
    uuid.mockReturnValue(refreshedRequestId);
    expect(await start(3)).toEqual({ kind: "started" });
    expect(mutate).toHaveBeenLastCalledWith({
      chapterId,
      requestId: refreshedRequestId,
      expectedChapterNumber: 3,
    });
  });

  it("does not replace a conflicting request ID or start another call", async () => {
    const { start, mutate, requests, uuid } = setup();
    mutate.mockRejectedValueOnce(new ConvexError({ code: "call_request_conflict" }));
    expect(await start()).toEqual({ kind: "conflict" });
    expect(requests.conflicted(chapterId)).toBe(true);
    expect(await start()).toEqual({ kind: "conflict" });
    expect(await start(3)).toEqual({ kind: "conflict" });
    expect(uuid).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls).toEqual([[expectedRequest]]);
  });

  it("redacts server errors and fails closed on malformed or mismatched receipts", async () => {
    const { start, mutate, requests } = setup();
    mutate
      .mockRejectedValueOnce(
        new ConvexError({ code: "call_access_denied", message: "private account details" }),
      )
      .mockResolvedValueOnce({ ...receipt, chapterId })
      .mockResolvedValueOnce({ ...receipt, chapterNumber: 5 })
      .mockResolvedValueOnce({ ...receipt, callId: "" });
    expect(await start()).toEqual({
      kind: "denied",
      message: "Your family access does not allow this call.",
    });
    expect(await start()).toMatchObject({ kind: "retry" });
    expect(await start()).toMatchObject({ kind: "retry" });
    expect(await start()).toMatchObject({ kind: "retry" });
    expect(requests.pending(chapterId)).toEqual(expectedRequest);
  });
});
