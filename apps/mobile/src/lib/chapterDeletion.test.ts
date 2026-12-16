import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import { AdultReverificationError, buildReverificationRequest } from "./adultReverification";
import {
  chapterDeletionStatusMessage,
  createChapterDeletionAttempt,
  latestChapterDeletionStatus,
  readChapterDeletionStatus,
} from "./chapterDeletion";

const payload = { chapterId: "chapter-one", requestId: "request-one" };
const proof = "synthetic-proof";
const quarantined = { status: "quarantined", updatedAt: 10 } as const;
const partial = { status: "partial", updatedAt: 12 } as const;
const completed = { status: "completed", updatedAt: 13 } as const;

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, waiting };
}

type AttemptOptions = Parameters<typeof createChapterDeletionAttempt>[0];

function harness(overrides: Partial<AttemptOptions> = {}) {
  let active = true;
  const mutate = vi.fn<AttemptOptions["mutate"]>(async () => quarantined);
  const verify = vi.fn<AttemptOptions["verify"]>(async (_, send) => send(proof));
  const submit = createChapterDeletionAttempt({
    payload,
    mutate,
    verify,
    isActive: () => active,
    ...overrides,
  });
  return {
    submit,
    verify,
    mutate,
    invalidate: () => {
      active = false;
    },
  };
}

describe("mobile chapter removal commands", () => {
  it("binds the proof to the exact chapter and request and sends it only to the mutation", async () => {
    const verify = vi.fn<AttemptOptions["verify"]>(async (command, send) => {
      expect(buildReverificationRequest(command)).toEqual({
        action: "chapterDeletion:requestChapterDeletion",
        payload,
      });
      return send(proof);
    });
    const { submit, mutate } = harness({ verify });
    await expect(submit()).resolves.toEqual({ kind: "accepted", status: quarantined });
    expect(mutate.mock.calls).toEqual([[{ ...payload, recentAuthProof: proof }]]);
  });

  it("coalesces a duplicate while verifying and retains the request ID on an ambiguous retry", async () => {
    const verified = barrier();
    const verify = vi.fn<AttemptOptions["verify"]>(async (_, send) => {
      await verified.waiting;
      return send(proof);
    });
    const { submit, mutate } = harness({ verify });
    mutate.mockRejectedValueOnce(new Error("acknowledgement lost"));
    const first = submit();
    await expect(submit()).resolves.toBeNull();
    expect(verify).toHaveBeenCalledTimes(1);
    expect(mutate).not.toHaveBeenCalled();
    verified.release();
    await expect(first).resolves.toEqual({ kind: "unconfirmed" });
    await expect(submit()).resolves.toEqual({ kind: "accepted", status: quarantined });
    expect(mutate.mock.calls).toEqual([
      [{ ...payload, recentAuthProof: proof }],
      [{ ...payload, recentAuthProof: proof }],
    ]);
  });

  it("blocks a proof callback when the route backgrounds or the session is replaced", async () => {
    const verified = barrier();
    const { submit, mutate, invalidate } = harness({
      verify: async (_, send) => {
        await verified.waiting;
        return send(proof);
      },
    });
    const pending = submit();
    invalidate();
    verified.release();
    await expect(pending).resolves.toBeNull();
    await expect(submit()).resolves.toBeNull();
    expect(mutate).not.toHaveBeenCalled();

    // The next focused Vault scope owns an independent attempt.
    const foreground = harness();
    await expect(foreground.submit()).resolves.toEqual({
      kind: "accepted",
      status: quarantined,
    });
    expect(foreground.mutate).toHaveBeenCalledTimes(1);
  });

  it("ignores an acknowledgement delivered after the route becomes inactive", async () => {
    const sent = barrier();
    const acknowledged = barrier();
    const { submit, invalidate } = harness({
      mutate: async () => {
        sent.release();
        await acknowledged.waiting;
        return completed;
      },
    });
    const pending = submit();
    await sent.waiting;
    invalidate();
    acknowledged.release();
    await expect(pending).resolves.toBeNull();
  });

  it("does not send a mutation after cancelling adult verification", async () => {
    const { submit, mutate } = harness({
      verify: async () => {
        throw new AdultReverificationError("cancelled");
      },
    });
    await expect(submit()).resolves.toEqual({ kind: "cancelled" });
    expect(mutate).not.toHaveBeenCalled();
  });

  it.each([
    ["chapter_deletion_denied", { kind: "denied" }],
    ["recent_authentication_required", { kind: "verification" }],
    ["chapter_deletion_request_conflict", { kind: "unavailable" }],
    ["chapter_deletion_call_unavailable", { kind: "verification" }],
  ])("maps a server %s without surfacing sensitive error data", async (code, outcome) => {
    const { submit, mutate } = harness();
    mutate.mockRejectedValue(new ConvexError({ code, hidden: "synthetic-private" }));
    const result = await submit();
    expect(result).toMatchObject(outcome);
    expect(JSON.stringify(result)).not.toContain("synthetic-private");
  });

  it("treats malformed receipts as an unconfirmed submission", async () => {
    const { submit, mutate } = harness();
    mutate.mockResolvedValue({ ...completed, unexpected: true });
    await expect(submit()).resolves.toEqual({ kind: "unconfirmed" });
  });
});

describe("mobile chapter removal status", () => {
  it("reads an independent removal receipt when the Vault detail is gone", () => {
    expect(readChapterDeletionStatus(null)).toBeNull();
    expect(readChapterDeletionStatus(completed)).toEqual(completed);
    expect(chapterDeletionStatusMessage(completed.status)).toBe("Chapter removed.");
    expect(chapterDeletionStatusMessage(partial.status)).toContain("still needs to be removed");
  });

  it("retains quarantine and gives completed receipts precedence over late or empty snapshots", () => {
    expect(latestChapterDeletionStatus(null, quarantined)).toEqual(quarantined);
    expect(latestChapterDeletionStatus(quarantined, partial)).toEqual(partial);
    expect(latestChapterDeletionStatus(partial, quarantined)).toEqual(partial);
    expect(latestChapterDeletionStatus(completed, quarantined)).toEqual(completed);
    expect(latestChapterDeletionStatus({ ...partial, updatedAt: 14 }, completed)).toEqual(
      completed,
    );
    expect(() => readChapterDeletionStatus({ status: "deleted", updatedAt: 13 })).toThrow();
  });
});
