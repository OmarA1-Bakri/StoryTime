import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chapterReconnectPending,
  chapterViewSchema,
  ChapterController,
  initialChapterMediaSnapshot,
  requestChapterToken,
  requiresChapterRejoin,
} from "../app/app/calls/chapter";
import type {
  ChapterMediaSnapshot,
  ChapterRoom,
  ChapterView,
  ConnectChapterRoom,
} from "../app/app/calls/chapter";
import { clerkCallBackend } from "../app/app/calls/convex";
import { createLiveKitChapterConnector } from "../app/app/calls/livekit";
import { CallServerFailure, classifyCall } from "../app/app/calls/model";
import type { CallView } from "../app/app/calls/model";

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  auth.mockReset();
});

const chapter = {
  callId: "call_fixture",
  version: 15,
  authorityRevision: 7,
  role: "child",
  stage: "ready",
  remotePresent: false,
  childPresent: false,
} satisfies ChapterView;

const grant = {
  serverUrl: "wss://fixture.livekit.cloud",
  token: "synthetic-grant",
  expiresAt: 2000,
};
const input = { callId: chapter.callId, expectedCallVersion: 15, expectedAuthorityRevision: 7 };
const participantSid = "PA_fixture";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function chapterRoom(sid = participantSid) {
  let snapshot: ChapterMediaSnapshot = {
    ...initialChapterMediaSnapshot(),
    connection: "connected",
  };
  const listeners = new Set<() => void>();
  const room: ChapterRoom = {
    participantSid: sid,
    getMedia: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    startMedia: vi.fn(async () => {
      snapshot = { ...snapshot, cameraEnabled: true, microphoneEnabled: true };
      for (const listener of listeners) listener();
    }),
    stopMedia: vi.fn(async () => {
      snapshot = {
        ...snapshot,
        cameraEnabled: false,
        microphoneEnabled: false,
        localVideo: null,
        remoteVideo: null,
        remoteAudio: null,
      };
      for (const listener of listeners) listener();
    }),
    disconnect: vi.fn(async () => {
      snapshot = { ...snapshot, connection: "disconnected" };
      for (const listener of listeners) listener();
    }),
  };
  return {
    room,
    setMedia: (value: Partial<ChapterMediaSnapshot>) => {
      snapshot = { ...snapshot, ...value };
      for (const listener of listeners) listener();
    },
  };
}

function fixture(
  initial: ChapterView | null = chapter,
  connect: ConnectChapterRoom = vi.fn(async () => chapterRoom().room),
) {
  let view = initial;
  const token = vi.fn(async (_input: typeof input, _signal: AbortSignal) => grant);
  const read = vi.fn(async (_callId: string) => view);
  const controller = new ChapterController(chapter.callId, read, token, connect, () => 1000);
  return {
    controller,
    read,
    token,
    setView: (value: ChapterView | null) => {
      view = value;
    },
  };
}

describe("web chapter access", () => {
  it("uses the exact same-session query, accepts null, and rejects unexpected response fields", async () => {
    auth.mockResolvedValue({
      userId: "adult",
      sessionId: "session_fixture",
      getToken: async () => "synthetic",
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const result = (value: unknown) => new Response(JSON.stringify({ status: "success", value }));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(result(chapter))
      .mockResolvedValueOnce(result(null))
      .mockResolvedValueOnce(result({ ...chapter, roomName: "unexpected" }));
    vi.stubGlobal("fetch", fetcher);
    const backend = await clerkCallBackend("session_fixture");
    await expect(backend.chapter(chapter.callId)).resolves.toEqual(chapter);
    await expect(backend.chapter(chapter.callId)).resolves.toBeNull();
    await expect(backend.chapter(chapter.callId)).rejects.toMatchObject({ reason: "unavailable" });
    expect(fetcher).toHaveBeenCalledWith(
      "https://fixture.convex.cloud/api/query",
      expect.objectContaining({
        headers: { Authorization: "Bearer synthetic", "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "chapterView:read",
          args: [{ callId: chapter.callId }],
          format: "convex_encoded_json",
        }),
        cache: "no-store",
      }),
    );
    expect(chapterViewSchema.safeParse({ ...chapter, childPresent: "true" }).success).toBe(false);
  });

  it("requests only the restricted join grant with same-origin cookies and an abort signal", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(grant))
      .mockResolvedValueOnce(
        Response.json({ error: "media_authorization_denied" }, { status: 403 }),
      )
      .mockResolvedValueOnce(Response.json({ ...grant, serverUrl: "ws://localhost.example" }));
    const { signal } = new AbortController();
    await expect(requestChapterToken(input, signal, fetcher)).resolves.toEqual(grant);
    expect(fetcher).toHaveBeenNthCalledWith(1, "/api/livekit/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ purpose: "chapter", ...input }),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
    });
    await expect(requestChapterToken(input, signal, fetcher)).rejects.toMatchObject({
      reason: "denied",
    });
    await expect(requestChapterToken(input, signal, fetcher)).rejects.toMatchObject({
      reason: "unavailable",
    });
  });

  it("keeps the inherited cancellation capability for confirmed caller handoffs", () => {
    const call = { status: "HANDOFF_CONFIRMED", canCancel: true } as CallView;
    expect(
      classifyCall(call, { now: 1000, locallyAccepted: false, observedRinging: false }),
    ).toMatchObject({ phase: "chapter", canCancel: true });
  });
});

describe("web chapter waiting room", () => {
  it.each(["remote", "child"] as const)(
    "recovers the %s role without auto-joining or inventing peer presence",
    async (role) => {
      const first = chapterRoom();
      const rejoined = chapterRoom("PA_rejoined");
      const connect = vi
        .fn<ConnectChapterRoom>()
        .mockResolvedValueOnce(first.room)
        .mockResolvedValueOnce(rejoined.room);
      const { controller, token, setView } = fixture({ ...chapter, role }, connect);
      controller.setEnabled(true);
      await controller.refresh();
      expect(controller.getState()).toMatchObject({ connection: "idle" });
      expect(token).not.toHaveBeenCalled();
      await controller.join();
      expect(token).toHaveBeenCalledTimes(1);
      expect(token).toHaveBeenCalledWith(input, expect.any(AbortSignal));
      expect(controller.getState()).toMatchObject({
        connection: "connected",
        participantSid,
        access: { view: { role, remotePresent: false, childPresent: false } },
      });
      setView({ ...chapter, role, remotePresent: true, childPresent: true });
      await controller.refresh();
      expect(controller.getState()).toMatchObject({
        access: { view: { remotePresent: true, childPresent: true } },
      });
      connect.mock.calls[0]?.[2]();
      expect(controller.getState().connection).toBe("disconnected");
      expect(controller.getState().participantSid).toBeNull();
      controller.leave();
      expect(token).toHaveBeenCalledTimes(1);
      await controller.join();
      expect(token).toHaveBeenCalledTimes(2);
      expect(controller.getState().participantSid).toBe("PA_rejoined");
    },
  );

  it("keeps preparing, failed, unavailable and denied projections ineligible", async () => {
    const { controller, token, read, setView } = fixture(null);
    controller.setEnabled(true);
    await controller.refresh();
    expect(controller.getState().access.kind).toBe("empty");
    for (const stage of ["preparing", "failed"] as const) {
      setView({ ...chapter, stage });
      await controller.refresh();
      expect(controller.getState().access).toMatchObject({ kind: "available", view: { stage } });
      await controller.join();
    }
    setView(null);
    await controller.refresh();
    expect(controller.getState().access.kind).toBe("denied");
    await controller.join();
    read.mockRejectedValueOnce(new CallServerFailure("denied"));
    await controller.refresh();
    expect(controller.getState().access).toEqual({ kind: "error", reason: "denied" });
    await controller.join();
    expect(token).not.toHaveBeenCalled();
  });

  it.each(["revoked", "stale", "unmounted", "left"] as const)(
    "ignores a token that arrives after the attempt is %s",
    async (outcome) => {
      const connect = vi.fn<ConnectChapterRoom>().mockResolvedValue(chapterRoom().room);
      const { controller, token, setView } = fixture(chapter, connect);
      const issued = deferred<typeof grant>();
      const started = deferred<void>();
      token.mockImplementationOnce(() => {
        started.resolve();
        return issued.promise;
      });
      controller.setEnabled(true);
      await controller.refresh();
      const joining = controller.join();
      await started.promise;
      if (outcome === "left") controller.leave();
      else if (outcome === "unmounted") controller.setEnabled(false);
      else {
        setView(outcome === "revoked" ? null : { ...chapter, version: 16 });
        await controller.refresh();
      }
      issued.resolve(grant);
      await joining;
      expect(token.mock.calls[0]?.[1].aborted).toBe(true);
      expect(connect).not.toHaveBeenCalled();
      expect(controller.getState().connection).toBe("disconnected");
    },
  );

  it("keeps the exact connected room through the ACTIVE transition and still stops on authority loss", async () => {
    const current = chapterRoom();
    const connect = vi.fn<ConnectChapterRoom>(async () => current.room);
    const { controller, setView } = fixture(chapter, connect);
    controller.setEnabled(true);
    await controller.refresh();
    await controller.join();
    expect(controller.getState().connection).toBe("connected");

    setView({ ...chapter, version: 16 });
    await controller.refresh();
    expect(controller.getState()).toMatchObject({
      connection: "connected",
      participantSid,
      access: { view: { version: 16 } },
    });
    expect(current.room.disconnect).not.toHaveBeenCalled();

    setView(null);
    await controller.refresh();
    expect(controller.getState()).toMatchObject({
      connection: "connected",
      participantSid,
    });
    expect(current.room.disconnect).not.toHaveBeenCalled();

    setView({ ...chapter, version: 17, authorityRevision: 8 });
    await controller.refresh();
    expect(controller.getState()).toMatchObject({
      connection: "disconnected",
      participantSid: null,
    });
    expect(current.room.disconnect).toHaveBeenCalled();
  });

  it("disconnects an established room on authority loss", async () => {
    const connect = vi.fn<ConnectChapterRoom>().mockResolvedValue(chapterRoom().room);
    const { controller, setView } = fixture(chapter, connect);
    controller.setEnabled(true);
    await controller.refresh();
    await controller.join();
    setView({ ...chapter, authorityRevision: 8 });
    await controller.refresh();
    expect(connect.mock.calls[0]?.[1].aborted).toBe(true);
    expect(controller.getState().connection).toBe("disconnected");
  });

  it("clears the signed-loss connection and rejoins only with fresh access and a fresh token", async () => {
    const first = chapterRoom();
    const rejoined = chapterRoom("PA_rejoined");
    const connect = vi
      .fn<ConnectChapterRoom>()
      .mockResolvedValueOnce(first.room)
      .mockResolvedValueOnce(rejoined.room);
    const { controller, read, token, setView } = fixture(chapter, connect);
    controller.setEnabled(true);
    await controller.refresh();
    await controller.join();
    expect(controller.getState()).toMatchObject({
      connection: "connected",
      participantSid,
      signedLoss: false,
    });

    // The SDK reports a signed transport loss for the exact connected room.
    connect.mock.calls[0]?.[2]();
    expect(controller.getState()).toMatchObject({
      connection: "disconnected",
      participantSid: null,
      signedLoss: true,
      media: initialChapterMediaSnapshot(),
    });
    expect(controller.getRoom()).toBeNull();
    expect(first.room.disconnect).toHaveBeenCalledTimes(1);
    expect(token).toHaveBeenCalledTimes(1);
    expect(requiresChapterRejoin("RECONNECTING")).toBe(true);
    expect(requiresChapterRejoin("ACTIVE")).toBe(false);
    expect(chapterReconnectPending("ACTIVE", controller.getState().signedLoss)).toBe(true);
    expect(chapterReconnectPending("RECONNECTING", true)).toBe(false);

    // A background pause must not erase the signed-loss evidence or silently reconnect.
    controller.setEnabled(false);
    controller.setEnabled(true);
    await controller.refresh();
    expect(controller.getState().signedLoss).toBe(true);
    expect(token).toHaveBeenCalledTimes(1);

    await controller.refresh();
    const readsBeforeRejoin = read.mock.calls.length;
    setView({ ...chapter, version: 16, remotePresent: true, childPresent: true });
    await controller.rejoin();
    expect(read.mock.calls.length).toBeGreaterThan(readsBeforeRejoin);
    expect(token).toHaveBeenCalledTimes(2);
    expect(token.mock.calls[1]?.[0]).toEqual({
      callId: chapter.callId,
      expectedCallVersion: 16,
      expectedAuthorityRevision: 7,
    });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls[1]?.[1].aborted).toBe(false);
    expect(controller.getState()).toMatchObject({
      connection: "connected",
      participantSid: "PA_rejoined",
      signedLoss: false,
      access: { view: { version: 16, remotePresent: true, childPresent: true } },
    });
    expect(controller.getState().media).toMatchObject({
      localVideo: null,
      remoteVideo: null,
      remoteAudio: null,
      cameraEnabled: false,
      microphoneEnabled: false,
    });
    expect(controller.getRoom()).toBe(rejoined.room);

    // A late event from the lost connection cannot close or reconfigure the new connection.
    connect.mock.calls[0]?.[2]();
    first.setMedia({ connection: "reconnecting", cameraEnabled: true });
    expect(controller.getState()).toMatchObject({
      connection: "connected",
      participantSid: "PA_rejoined",
      signedLoss: false,
    });
    expect(controller.getRoom()).toBe(rejoined.room);
  });

  it("keeps a fresh RECONNECTING mount waiting for an explicit rejoin", async () => {
    const connect = vi.fn<ConnectChapterRoom>().mockResolvedValue(chapterRoom().room);
    const { controller, token } = fixture(chapter, connect);
    controller.setEnabled(true);
    await controller.refresh();
    expect(controller.getState()).toMatchObject({
      connection: "idle",
      participantSid: null,
      signedLoss: false,
    });
    expect(requiresChapterRejoin("RECONNECTING")).toBe(true);
    expect(token).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();

    await controller.rejoin();
    expect(token).toHaveBeenCalledTimes(1);
    expect(token.mock.calls[0]?.[0]).toEqual(input);
    expect(controller.getState()).toMatchObject({
      connection: "connected",
      participantSid,
      signedLoss: false,
    });
  });

  it("closes a late SDK connection without calling any media, playback, or subscription API", async () => {
    const sdkStarted = deferred<void>();
    const sdkConnect = deferred<void>();
    const connect = vi.fn(() => {
      sdkStarted.resolve();
      return sdkConnect.promise;
    });
    const disconnect = vi.fn(async () => undefined);
    const on = vi.fn().mockReturnThis();
    const removeAllListeners = vi.fn();
    const capture = vi.fn();
    const playback = vi.fn();
    const subscribe = vi.fn();
    const attach = vi.fn();
    class Room {
      connect = connect;
      disconnect = disconnect;
      on = on;
      removeAllListeners = removeAllListeners;
      localParticipant = {
        sid: participantSid,
        permissions: { canPublish: false, canPublishSources: [], canSubscribe: false },
        isCameraEnabled: false,
        isMicrophoneEnabled: false,
        setCameraEnabled: capture,
        setMicrophoneEnabled: capture,
        publishTrack: capture,
      };
      remoteParticipants = new Map([["participant", { setSubscribed: subscribe, attach }]]);
      startAudio = playback;
      startVideo = playback;
    }
    const sdk = {
      Room,
      RoomEvent: {
        TrackSubscribed: "trackSubscribed",
        TrackUnsubscribed: "trackUnsubscribed",
        TrackPublished: "trackPublished",
        LocalTrackPublished: "localTrackPublished",
        LocalTrackUnpublished: "localTrackUnpublished",
        ParticipantPermissionsChanged: "participantPermissionsChanged",
        ParticipantConnected: "participantConnected",
        ParticipantDisconnected: "participantDisconnected",
        ConnectionStateChanged: "connectionStateChanged",
        Disconnected: "disconnected",
        Reconnecting: "reconnecting",
        SignalReconnecting: "signalReconnecting",
      },
    } as unknown as typeof import("livekit-client");
    const connectRoom = createLiveKitChapterConnector(
      async () => sdk,
      () => 1000,
    );
    const { controller } = fixture(chapter, connectRoom);
    controller.setEnabled(true);
    await controller.refresh();
    const joining = controller.join();
    await sdkStarted.promise;
    controller.leave();
    expect(disconnect).toHaveBeenCalledTimes(1);
    sdkConnect.resolve();
    await joining;
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith(grant.serverUrl, grant.token, {
      autoSubscribe: false,
      maxRetries: 0,
    });
    expect(on).toHaveBeenCalledTimes(12);
    for (const event of ["disconnected", "reconnecting", "signalReconnecting"]) {
      expect(on).toHaveBeenCalledWith(event, expect.any(Function));
    }
    expect(removeAllListeners).toHaveBeenCalledTimes(1);
    for (const mediaAction of [capture, playback, subscribe, attach]) {
      expect(mediaAction).not.toHaveBeenCalled();
    }
    expect(controller.getState().connection).toBe("disconnected");
    expect(controller.getState().participantSid).toBeNull();

    await controller.join();
    expect(controller.getState()).toMatchObject({ connection: "connected", participantSid });
    on.mock.calls
      .filter(([event]) => event === "signalReconnecting")
      .at(-1)?.[1]();
    expect(controller.getState()).toMatchObject({
      connection: "disconnected",
      participantSid: null,
    });
    for (const mediaAction of [capture, playback, subscribe, attach]) {
      expect(mediaAction).not.toHaveBeenCalled();
    }
  });
});
