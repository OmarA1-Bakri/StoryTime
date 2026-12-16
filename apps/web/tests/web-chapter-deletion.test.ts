import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readChapter, submitChapterDeletion } from "../app/app/library/actions";
import { reconcileDeletion, watchVault, type Snapshot } from "../app/app/library/model";

const { auth, issue, prompt } = vi.hoisted(() => ({
  auth: vi.fn(),
  issue: vi.fn(),
  prompt: vi.fn(() => ({ clerk_error: "reverification_required" })),
}));
vi.mock("@clerk/nextjs/server", () => ({ auth, reverificationError: prompt }));
vi.mock("../app/api/adult/reverification/issuer", () => ({ issueWebActionAuthorization: issue }));

const fetchConvex = vi.fn<typeof fetch>();
const chapterId = "chapter_one";
const requestId = "original_attempt";
const accepted = { status: "quarantined", updatedAt: 10 } as const;
const complete = { status: "completed", updatedAt: 20 } as const;
const ready = {
  kind: "detail",
  entry: {
    chapterId,
    profileId: "shared_profile",
    createdAt: 1,
    updatedAt: 2,
    status: "READY",
    replay: { canPlay: true, durationMs: 1000, captionCueCount: 1, sizeBytes: 100 },
  },
} satisfies Snapshot;

function response(value: unknown) {
  return Response.json({ status: "success", value });
}

function failure(code: string) {
  return Response.json({ status: "error", errorData: { code } }, { status: 560 });
}

function request(index: number) {
  return JSON.parse(String(fetchConvex.mock.calls[index]?.[1]?.body));
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://deletion.synthetic.invalid");
  vi.stubGlobal("fetch", fetchConvex);
  auth.mockResolvedValue({ userId: "adult", sessionId: "session", getToken: async () => "read" });
  issue.mockResolvedValue({ ok: true, convexToken: "verified", recentAuthProof: "action-proof" });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("Library chapter deletion", () => {
  it("binds proof and mutation to the exact chapter and request in the same adult session", async () => {
    fetchConvex.mockResolvedValueOnce(response(null)).mockResolvedValueOnce(response(accepted));
    expect(await submitChapterDeletion("session", chapterId, requestId, true)).toEqual({
      kind: "deletion",
      status: accepted,
    });
    expect(request(0)).toMatchObject({
      path: "chapterDeletion:getChapterDeletionStatus",
      args: [{ chapterId }],
    });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith({
      expectedSession: "session",
      command: {
        action: "chapterDeletion:requestChapterDeletion",
        payload: { chapterId, requestId },
      },
    });
    expect(request(1).args).toEqual([{ chapterId, requestId, recentAuthProof: "action-proof" }]);
    expect(request(1).path).toBe("chapterDeletion:requestChapterDeletion");
    expect(fetchConvex.mock.calls[1]).toEqual([
      "https://deletion.synthetic.invalid/api/mutation",
      expect.objectContaining({
        cache: "no-store",
        redirect: "error",
        headers: expect.objectContaining({ Authorization: "Bearer verified" }),
      }),
    ]);
  });

  it("rejects invalid identities and inputs before issuing a proof or reading status", async () => {
    expect(await submitChapterDeletion("old_session", chapterId, requestId, true)).toEqual({
      kind: "denied",
    });
    expect(await submitChapterDeletion("session", "../chapter", requestId, true)).toEqual({
      kind: "invalid",
    });
    expect(await submitChapterDeletion("session", chapterId, "", true)).toEqual({
      kind: "invalid",
    });
    expect(fetchConvex).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
  });

  it("allows a Clerk prompt only when requested and never mutates without fresh proof", async () => {
    fetchConvex.mockImplementation(async () => response(null));
    issue.mockResolvedValue({ ok: false, code: "recent_authentication_required" });
    expect(await submitChapterDeletion("session", chapterId, requestId, true)).toMatchObject({
      kind: "recent_auth",
    });
    expect(await submitChapterDeletion("session", chapterId, requestId, false)).toEqual({
      kind: "recent_auth",
    });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(fetchConvex.mock.calls.map(([url]) => String(url))).toEqual([
      "https://deletion.synthetic.invalid/api/query",
      "https://deletion.synthetic.invalid/api/query",
    ]);
  });

  it.each([
    ["chapter_deletion_denied", "denied"],
    ["chapter_deletion_call_unavailable", "call_unavailable"],
    ["chapter_deletion_request_conflict", "invalid"],
    ["unexpected_error", "uncertain"],
  ])("maps %s to %s without exposing provider details", async (code, kind) => {
    fetchConvex.mockResolvedValueOnce(response(null)).mockResolvedValueOnce(failure(code));
    expect(await submitChapterDeletion("session", chapterId, requestId, false)).toEqual({ kind });
  });

  it("recovers a committed request after a lost mutation acknowledgement", async () => {
    fetchConvex
      .mockResolvedValueOnce(response(null))
      .mockRejectedValueOnce(Error("synthetic lost acknowledgement"))
      .mockResolvedValueOnce(response(accepted));
    expect(await submitChapterDeletion("session", chapterId, requestId, true)).toEqual({
      kind: "uncertain",
    });
    expect(await submitChapterDeletion("session", chapterId, requestId, true)).toEqual({
      kind: "deletion",
      status: accepted,
    });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(fetchConvex).toHaveBeenCalledTimes(3);
  });

  it("loads a completed receipt directly after reload and never asks for replay metadata", async () => {
    fetchConvex.mockResolvedValueOnce(response(complete));
    expect(await readChapter("session", chapterId)).toEqual({ kind: "deletion", status: complete });
    expect(fetchConvex).toHaveBeenCalledTimes(1);
    expect(request(0).args).toEqual([{ chapterId }]);
  });

  it("keeps authorization scoped and fails closed when status is malformed", async () => {
    fetchConvex.mockResolvedValueOnce(response(null)).mockResolvedValueOnce(response(null));
    expect(await readChapter("session", chapterId)).toEqual({ kind: "denied" });
    fetchConvex.mockResolvedValueOnce(response({ ...complete, privateLocator: "unexpected" }));
    expect(await readChapter("session", chapterId)).toEqual({ kind: "unavailable" });
    expect(fetchConvex).toHaveBeenCalledTimes(3);
  });

  it("allows a sibling replay when it has no deletion status", async () => {
    const sibling = { ...ready.entry, chapterId: "sibling_chapter" };
    fetchConvex.mockResolvedValueOnce(response(null)).mockResolvedValueOnce(response(sibling));
    expect(await readChapter("session", sibling.chapterId)).toEqual({
      kind: "detail",
      entry: sibling,
    });
    expect(request(1).args).toEqual([{ chapterId: sibling.chapterId }]);
  });

  it("holds quarantine through stale Vault reads and preserves terminal completion", () => {
    const pending = { kind: "deletion", status: accepted } satisfies Snapshot;
    const finished = { kind: "deletion", status: complete } satisfies Snapshot;
    const intermediate = {
      kind: "deletion",
      status: { status: "partial", updatedAt: 15 },
    } satisfies Snapshot;
    expect(reconcileDeletion(pending, ready)).toBe(pending);
    expect(reconcileDeletion(intermediate, pending)).toBe(intermediate);
    expect(reconcileDeletion(finished, intermediate)).toBe(finished);
    expect(reconcileDeletion(finished, { kind: "denied" })).toEqual({ kind: "denied" });
  });

  it("drops a blocked READY response after admission and polls until deletion completes", async () => {
    vi.useFakeTimers();
    let late!: (value: Snapshot) => void;
    const initial = watchVault(
      () =>
        new Promise<Snapshot>((resolve) => {
          late = resolve;
        }),
      vi.fn(() => {
        throw Error("stopped watch published READY");
      }),
    );
    initial();
    late(ready);
    const status = vi
      .fn()
      .mockResolvedValueOnce({ kind: "deletion", status: accepted })
      .mockResolvedValueOnce({ kind: "deletion", status: complete });
    const publish = vi.fn();
    const stop = watchVault(status, publish);
    await vi.advanceTimersByTimeAsync(5000);
    expect(publish.mock.calls).toEqual([
      [{ kind: "deletion", status: accepted }],
      [{ kind: "deletion", status: complete }],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
});
