import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewContinuation, startContinuation } from "../app/app/library/actions";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@clerk/nextjs/server", () => ({ auth }));
const request = vi.fn<typeof fetch>();
const command = {
  chapterId: "source_chapter",
  expectedChapterNumber: 2,
  requestId: "c91ab68b-779e-4d00-a286-8eaa9a2c5358",
};
const preview = {
  chapterNumber: 1,
  nextChapterNumber: 2,
  title: "The Moon Garden",
  summary: "Explore the garden again with the same companions.",
};
const receipt = { chapterId: "new_chapter", callId: "new_call", chapterNumber: 2 };
const read = () => previewContinuation("adult-session", command.chapterId);
const start = () => startContinuation("adult-session", command);

function reply(value: unknown) {
  request.mockResolvedValueOnce(Response.json({ status: "success", value }));
}

function fail(code: string) {
  request.mockResolvedValueOnce(
    Response.json(
      { status: "error", errorMessage: "private detail", errorData: { code } },
      { status: 560 },
    ),
  );
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://synthetic.invalid");
  vi.stubGlobal("fetch", request);
  auth.mockResolvedValue({
    userId: "adult",
    sessionId: "adult-session",
    getToken: async () => "synthetic",
  });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("adult Library continuation actions", () => {
  it("rejects invalid input and a changed adult session before crossing the backend boundary", async () => {
    expect(await previewContinuation("adult-session", "../chapter")).toEqual({ kind: "denied" });
    expect(await previewContinuation("other-session", command.chapterId)).toEqual({
      kind: "denied",
    });
    expect(await startContinuation("other-session", command)).toEqual({ kind: "denied" });
    expect(await startContinuation("adult-session", { ...command, requestId: "invalid" })).toEqual({
      kind: "invalid",
    });
    expect(
      await startContinuation("adult-session", { ...command, expectedChapterNumber: 1 }),
    ).toEqual({ kind: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it("uses a read-only preview and keeps empty, denied, and unavailable distinct", async () => {
    reply(preview);
    expect(await read()).toEqual({ kind: "preview", preview });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      "https://synthetic.invalid/api/query",
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        redirect: "error",
        headers: { Authorization: "Bearer synthetic", "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "chapterContinuation:preview",
          args: [{ chapterId: command.chapterId }],
          format: "convex_encoded_json",
        }),
      }),
    );
    reply(null);
    expect(await read()).toEqual({ kind: "empty" });
    fail("child_mode_locked");
    expect(await read()).toEqual({ kind: "denied" });
    request.mockRejectedValueOnce(new Error("private provider failure"));
    expect(await read()).toEqual({ kind: "unavailable" });
  });

  it("offers the next available number even when continuing from an earlier chapter", async () => {
    const olderChapter = { ...preview, nextChapterNumber: 4 };
    reply(olderChapter);
    expect(await read()).toEqual({ kind: "preview", preview: olderChapter });
  });

  it.each([
    { ...preview, nextChapterNumber: 1 },
    { ...preview, title: "x".repeat(65) },
    { ...preview, summary: "x".repeat(241) },
    { ...preview, transcript: "must never be sent to the client" },
  ])("rejects unexpected preview fields and bounds", async (value) => {
    reply(value);
    expect(await read()).toEqual({ kind: "unavailable" });
  });

  it("forwards the exact command on a same-ID retry after a response loss", async () => {
    request.mockRejectedValueOnce(new Error("response lost"));
    reply(receipt);
    expect(await start()).toEqual({ kind: "unavailable" });
    expect(await start()).toEqual({ kind: "started" });
    expect(request).toHaveBeenCalledTimes(2);
    for (const [url, options] of request.mock.calls) {
      expect(url).toBe("https://synthetic.invalid/api/mutation");
      expect(JSON.parse(String(options?.body))).toEqual({
        path: "chapterContinuation:start",
        args: [command],
        format: "convex_encoded_json",
      });
    }
  });

  it.each([
    ["authentication_required", "denied"],
    ["call_access_denied", "denied"],
    ["child_mode_session_unavailable", "denied"],
    ["call_consent_unavailable", "denied"],
    ["call_entitlement_unavailable", "denied"],
    ["call_chapter_unavailable", "denied"],
    ["call_recipient_device_unavailable", "denied"],
    ["call_version_conflict", "stale"],
    ["call_conflict", "conflict"],
    ["call_request_conflict", "request_conflict"],
    ["provider_detail", "unavailable"],
  ])("normalizes %s to %s without leaking provider details", async (code, kind) => {
    fail(code);
    expect(await start()).toEqual({ kind });
  });

  it.each([
    { ...receipt, chapterId: command.chapterId },
    { ...receipt, chapterNumber: 3 },
    { ...receipt, callId: "https://private.invalid" },
  ])(
    "fails closed when the returned receipt does not prove a new call and chapter",
    async (value) => {
      reply(value);
      expect(await start()).toEqual({ kind: "unavailable" });
    },
  );
});
