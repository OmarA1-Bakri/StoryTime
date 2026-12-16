import { buffer } from "node:stream/consumers";
import {
  expect,
  test,
  type Page,
  type Request as BrowserRequest,
  type Route,
} from "@playwright/test";
import type { ReplayEndpoint, BrowserRole, createBackend } from "./backend";
import type { ReplaySandbox, verifyPairedReplay } from "./replay";

type Backend = ReturnType<typeof createBackend>;
type OwnerPlayback = { session: string; grantId: string };
type Replay = Awaited<ReturnType<typeof verifyPairedReplay>> & {
  grant: { grantId: string; expiresAt: number };
};
const usage = {
  video: "videoBytes",
  captions: "captionsBytes",
  thumbnail: "thumbnailBytes",
} as const;
type Media = keyof typeof usage;
export type ReplayResponse = { resource: ReplayEndpoint; status: number; bytes: number };

export async function routeReplay(
  route: Route,
  backend: Backend,
  role: BrowserRole,
  observations: ReplayResponse[],
) {
  const request = route.request();
  const match = /^\/api\/replay\/([\w-]+)\/(session|played|video|captions|thumbnail)$/.exec(
    new URL(request.url()).pathname,
  );
  if (!match) return false;
  const [, chapterId, name] = match;
  const resource = name as ReplayEndpoint;
  const method = request.method();
  const allowed = resource === "session" || resource === "played" ? ["POST"] : ["GET", "HEAD"];
  if (!allowed.includes(method)) throw new Error("Unexpected synthetic replay method");
  const body = request.postDataBuffer();
  const headers = new Headers(await request.allHeaders());
  // Chromium adds Fetch Metadata as a request goes to the network. A fulfilled route can
  // intercept before then. Preserve the browser header when present and derive the
  // same-origin case from the actual initiating frame for this in-process transport.
  if (
    !headers.has("sec-fetch-site") &&
    new URL(request.frame().url()).origin === new URL(request.url()).origin
  ) {
    headers.set("sec-fetch-site", "same-origin");
  }
  const {
    status,
    headers: responseHeaders,
    bytes,
  } = await backend.replay(
    role,
    chapterId,
    resource,
    new Request(request.url(), {
      method,
      headers,
      body: body ? Uint8Array.from(body) : undefined,
    }),
  );
  observations.push({ resource, status, bytes: bytes.length });
  await route.fulfill({
    status,
    headers: Object.fromEntries(responseHeaders),
    body: bytes,
  });
  return true;
}

export function fetchReplay(
  page: Page,
  path: string,
  options: { range?: string; method?: "POST" } = {},
) {
  return page.evaluate(
    async ({ path, options }) => {
      const response = await fetch(path, {
        method: options.method,
        headers: options.range ? { Range: options.range } : undefined,
        cache: "no-store",
        redirect: "error",
      });
      return {
        status: response.status,
        bytes: Array.from(new Uint8Array(await response.arrayBuffer())),
        contentRange: response.headers.get("Content-Range"),
        contentType: response.headers.get("Content-Type"),
        cacheControl: response.headers.get("Cache-Control"),
        location: response.headers.get("Location"),
      };
    },
    { path, options },
  );
}

export async function fetchOwnerReplayRange(
  page: Page,
  path: string,
  range: string,
  owner: OwnerPlayback,
) {
  const url = new URL(path, page.url()).href;
  const [request, response] = await Promise.all([
    page.waitForRequest(
      (request) =>
        request.method() === "GET" && request.url() === url && request.headers().range === range,
    ),
    fetchReplay(page, path, { range }),
  ]);
  await expectOwnerPlaybackCookies(request, owner);
  return response;
}

async function expectOwnerPlaybackCookies(request: BrowserRequest, owner: OwnerPlayback) {
  const cookies = (await request.headerValue("cookie"))?.split(";").map((cookie) => cookie.trim());
  const carriesCookie = (name: string, value: string) => {
    const matches = cookies?.filter((cookie) => cookie.startsWith(name + "="));
    return matches?.length === 1 && matches[0] === `${name}=${value}`;
  };
  expect(carriesCookie("__session", owner.session), "request carries the owner session").toBe(true);
  expect(
    carriesCookie("st_playback", owner.grantId),
    "request carries the same playback grant",
  ).toBe(true);
}

export async function verifyOwnerReplayIssuanceDenied(
  page: Page,
  chapterId: string,
  owner: OwnerPlayback,
) {
  const path = `/api/replay/${chapterId}/session`;
  const url = new URL(path, page.url()).href;
  const [wire, response] = await Promise.all([
    page.waitForResponse(
      (response) => response.url() === url && response.request().method() === "POST",
    ),
    fetchReplay(page, path, { method: "POST" }),
  ]);
  await expectOwnerPlaybackCookies(wire.request(), owner);
  expect(response.status).toBe(403);
  expect(response.bytes).toHaveLength(0);
  expect(response.location === null, "issuance denial has no redirect location").toBe(true);
  expect(await wire.headerValues("set-cookie")).toHaveLength(0);
}

function accounting(backend: Backend) {
  const chapter = backend.row("chapters");
  return structuredClone({
    playedAt: chapter.firstReplayReportedAt,
    usage: chapter.deliveryUsage,
    transfers: backend.db.tables.replayUsageTransfers ?? [],
  });
}

export async function playFromLibrary(
  { page, replayResponses }: { page: Page; replayResponses: ReplayResponse[] },
  backend: Backend,
  sandbox: ReplaySandbox,
  { publication, video: reference, evidence, grant }: Replay,
  approvedPixels: number[],
  illustrationTime: number,
) {
  const { chapterId } = publication;
  const base = "/api/replay/" + chapterId;
  const libraryUrl = new URL("/app/library", page.url());
  const observationStart = replayResponses.length;
  await page.bringToFront();
  await page.goto(libraryUrl.href);
  await expect(page.getByRole("heading", { name: "Story library" })).toBeVisible();
  const chapter = page.getByRole("link", { name: /Chapter .*Ready/ });
  await expect(chapter).toHaveAttribute("href", "/app/library/" + chapterId);
  const session = page.waitForResponse(
    (response) => new URL(response.url()).pathname === base + "/session",
  );
  await chapter.click();
  await expect(page.getByRole("heading", { name: "Chapter replay" })).toBeVisible();
  const admitted = await session;
  expect(admitted.status()).toBe(200);
  expect(await admitted.json()).toEqual({ playbackId: grant.grantId, expiresAt: grant.expiresAt });

  const video = page.locator('video[aria-label="Chapter replay"]');
  await expect(video).toHaveAttribute("src", base + "/video");
  await expect(video).toHaveAttribute("poster", base + "/thumbnail");
  await expect(video.locator("track")).toHaveAttribute("src", base + "/captions");
  await expect
    .poll(() =>
      video.evaluate((el: HTMLVideoElement) => ({
        width: el.videoWidth,
        height: el.videoHeight,
        durationMs: Math.round(el.duration * 1000),
        currentSrc: el.currentSrc,
      })),
    )
    .toEqual({
      width: evidence.width,
      height: evidence.height,
      durationMs: evidence.durationMs,
      currentSrc: new URL(base + "/video", libraryUrl).href,
    });

  const savedCaptions = (backend.db.tables.chapterTurnScenes ?? []).map(({ caption }) => caption);
  const cues = () =>
    video.evaluate((el: HTMLVideoElement) =>
      Array.from(el.textTracks[0]?.cues ?? [], (cue) => (cue as VTTCue).text),
    );
  await expect.poll(async () => (await cues()).length).toBe(evidence.captionCueCount);
  expect(await cues()).toEqual(savedCaptions.map((caption) => "Story (AI-assisted): " + caption));
  const captionsMode = () => video.evaluate((el: HTMLVideoElement) => el.textTracks[0]?.mode);
  await page.getByRole("button", { name: "Hide captions", exact: true }).click();
  await expect.poll(captionsMode).toBe("disabled");
  await page.getByRole("button", { name: "Show captions", exact: true }).click();
  await expect.poll(captionsMode).toBe("showing");

  const range = await fetchReplay(page, base + "/video", { range: "bytes=0-31" });
  const expected = await buffer(
    await sandbox.storage.readPinned(reference, { offset: 0, length: 32 }),
  );
  expect(range).toEqual({
    status: 206,
    bytes: Array.from(expected),
    contentRange: `bytes 0-31/${evidence.videoBytes}`,
    contentType: "video/mp4",
    cacheControl: "private, no-store, no-transform",
    location: null,
  });
  expect(accounting(backend).playedAt).toBeUndefined();
  const playedResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === base + "/played",
  );
  await video.press("Space");
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime))
    .toBeGreaterThan(0.5);
  expect((await playedResponse).status()).toBe(204);
  const playback = await video.evaluate((el: HTMLVideoElement) => ({
    currentTime: el.currentTime,
    decodedFrames: el.getVideoPlaybackQuality().totalVideoFrames,
    playedSeconds: el.played.length ? el.played.end(0) - el.played.start(0) : 0,
  }));
  expect(playback.decodedFrames).toBeGreaterThan(1);
  expect(playback.playedSeconds).toBeGreaterThan(0.5);

  const replayPixels = await video.evaluate(async (el: HTMLVideoElement, time) => {
    el.pause();
    await new Promise<void>((resolve) => {
      el.addEventListener("seeked", () => resolve(), { once: true });
      el.currentTime = time;
    });
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 12;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas is unavailable");
    // The replay fits the 4:3 illustration into the centered 960 by 540 scene panel.
    context.drawImage(el, 144, 24, 720, 540, 0, 0, canvas.width, canvas.height);
    return Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
  }, illustrationTime);
  expect(replayPixels).toHaveLength(approvedPixels.length);
  const meanPixelError =
    replayPixels.reduce(
      (sum, value, index) => sum + (index % 4 === 3 ? 0 : Math.abs(value - approvedPixels[index])),
      0,
    ) /
    (16 * 12 * 3);
  expect(meanPixelError).toBeLessThan(8);

  const limits = {
    video: evidence.videoBytes,
    captions: evidence.captionBytes,
    thumbnail: evidence.thumbnailBytes,
  };
  await expect
    .poll(() => {
      const saved = accounting(backend);
      const delivered = replayResponses
        .slice(observationStart)
        .filter(({ bytes, resource }) => bytes > 0 && Object.hasOwn(usage, resource));
      return Object.keys(usage).map((key) => {
        const resource = key as Media;
        const responses = delivered.filter((response) => response.resource === resource);
        const transfers = saved.transfers.filter((transfer) => transfer.resource === resource);
        return {
          covered: responses.some(({ bytes }) => bytes === limits[resource]),
          settled:
            responses.length === transfers.length && transfers.every(({ final }) => final === true),
          reconciled:
            Reflect.get(saved.usage ?? {}, usage[resource]) ===
            responses.reduce((n, { bytes }) => n + bytes, 0),
        };
      });
    })
    .toEqual(Array.from({ length: 3 }, () => ({ covered: true, settled: true, reconciled: true })));
  const saved = accounting(backend);
  expect(saved.playedAt).toEqual(expect.any(Number));
  expect(Number(saved.playedAt)).toBeGreaterThanOrEqual(Number(publication.createdAt));
  const savedGrant = backend.row("chapterPlaybackGrants");
  for (const transfer of saved.transfers) {
    expect(transfer).toMatchObject({
      chapterId,
      publicationId: publication._id,
      deviceId: savedGrant.deviceId,
      final: true,
      maxBytes: limits[transfer.resource as Media],
    });
    expect(Number(transfer.bytes)).toBeGreaterThan(0);
    expect(Number(transfer.bytes)).toBeLessThanOrEqual(Number(transfer.maxBytes));
  }
  await test.info().attach("Library playback measurements", {
    contentType: "application/json",
    body: JSON.stringify(
      {
        ...playback,
        illustrationTime,
        meanPixelError,
        width: evidence.width,
        height: evidence.height,
        captionCues: evidence.captionCueCount,
        firstPlaybackSaved: true,
        settledTransfers: saved.transfers.map(({ resource, bytes }) => ({ resource, bytes })),
      },
      null,
      2,
    ),
  });
  return saved;
}

export async function verifyReplayRevocation(
  page: Page,
  backend: Backend,
  { publication, grant }: Replay,
  played: ReturnType<typeof accounting>,
) {
  const base = "/api/replay/" + publication.chapterId;
  backend.advanceTurnTime(1_000);
  await expect(fetchReplay(page, base + "/played", { method: "POST" })).resolves.toMatchObject({
    status: 204,
    bytes: [],
  });
  expect(accounting(backend)).toEqual(played);

  const savedGrant = backend.row("chapterPlaybackGrants");
  const device = backend.db.tables.trustedDevices.find(({ _id }) => _id === savedGrant.deviceId);
  if (!device) throw new Error("Missing registered playback browser");
  const revoked = await backend.invoke<{ status: string; revokedAt: number }>(
    "devices:revoke",
    {
      deviceId: device._id,
      expectedVersion: device.version,
      environment: "test",
    },
    "remote",
  );
  expect(revoked.status).toBe("revoked");
  expect(revoked.revokedAt).toBeLessThan(grant.expiresAt);
  const cookies = await page.context().cookies(new URL(base + "/video", page.url()).href);
  expect(cookies).toContainEqual(
    expect.objectContaining({ name: "st_playback", value: grant.grantId }),
  );
  await expect(fetchReplay(page, base + "/video", { range: "bytes=32-63" })).resolves.toMatchObject(
    {
      status: 403,
      bytes: [],
      contentRange: null,
      location: null,
    },
  );
  for (const resource of ["captions", "thumbnail"]) {
    await expect(fetchReplay(page, base + "/" + resource)).resolves.toMatchObject({
      status: 403,
      bytes: [],
      location: null,
    });
  }
  for (const resource of ["played", "session"]) {
    await expect(
      fetchReplay(page, base + "/" + resource, { method: "POST" }),
    ).resolves.toMatchObject({
      status: 403,
      bytes: [],
    });
  }
  expect(accounting(backend)).toEqual(played);
  expect(backend.row("chapterReplayPublications")).toEqual(publication);
}
