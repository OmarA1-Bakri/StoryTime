import {
  CHAPTER_PLAYBACK_TTL_MS,
  chapterPlaybackGrantSchema,
  chapterPlaybackRequestSchema,
  chapterVaultEntrySchema,
  type ChapterVaultEntry,
} from "@storytime/validators/src/chapterVault";
import { ConvexError } from "convex/values";
import { normalizeReverificationApiBaseUrl } from "./adultReverification";

const maxCaptionBytes = 1024 * 1024;
const renewalLeadMs = 2_000;
const minimumPlaybackWindowMs = 5_000;
const requestTimeoutMs = 12_000;
const playbackReportTimeoutMs = 2_000;
let playbackReportSequence = 0;

export function readChapterAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const result = chapterPlaybackRequestSchema.shape.chapterId.safeParse(value);
  return result.success ? result.data : null;
}

export function readChapterDetail(value: unknown, chapterId: string): ChapterVaultEntry | null {
  if (value === null) return null;
  const entry = chapterVaultEntrySchema.parse(value);
  if (entry.chapterId !== chapterId) throw new Error("chapter_vault_address_mismatch");
  return entry;
}

export function vaultDenied(error: unknown) {
  if (!(error instanceof ConvexError)) return false;
  const data: unknown = error.data;
  if (typeof data !== "object" || data === null || !("code" in data)) return false;
  return (
    data.code === "vault_access_denied" ||
    data.code === "device_revoked" ||
    data.code === "device_binding_conflict" ||
    data.code === "device_session_required"
  );
}

export function chapterStatus(entry: ChapterVaultEntry) {
  switch (entry.status) {
    case "PROCESSING":
      return "Preparing the private replay. This page updates when it’s ready.";
    case "RECOVERABLE_FAILURE":
      return "The replay couldn’t be prepared. Check again for an updated status.";
    case "READY":
      return entry.replay.canPlay ? "Ready to watch" : "Watching this replay is unavailable.";
    case "DELETING":
      return "This chapter is being removed.";
  }
}

export function chapterDate(timestamp: number) {
  return new Date(timestamp).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function storageSize(bytes: number) {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

export function playbackTime(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function vaultRouteAccess(input: {
  focused: boolean;
  foreground: boolean;
  authLoaded: boolean;
  signedIn: boolean;
  account: { userId: string | null | undefined; sessionId: string | null | undefined };
  session: { userId: string; sessionId: string } | null;
  offline: boolean;
}) {
  if (!input.focused || !input.foreground) return "inactive";
  if (!input.authLoaded) return "loading";
  if (
    !input.signedIn ||
    !input.session ||
    input.account.userId !== input.session.userId ||
    input.account.sessionId !== input.session.sessionId
  ) {
    return "denied";
  }
  return input.offline ? "offline" : "ready";
}

export type VaultQueryState<T> =
  { kind: "loading" | "denied" | "error" } | { kind: "ready"; value: T };

export function readVaultQuery<T>(
  get: () => unknown,
  validate: (value: unknown) => T,
): VaultQueryState<T> {
  try {
    const value = get();
    return value === undefined ? { kind: "loading" } : { kind: "ready", value: validate(value) };
  } catch (error) {
    return { kind: vaultDenied(error) ? "denied" : "error" };
  }
}

type CaptionCue = { startMs: number; endMs: number; text: string };

function captionTime(value: string) {
  const match = /^(\d{2,}):([0-5]\d):([0-5]\d)\.(\d{3})$/.exec(value);
  if (!match) return NaN;
  const [hours, minutes, seconds, milliseconds] = match.slice(1).map(Number);
  return (hours * 3600 + minutes * 60 + seconds) * 1000 + milliseconds;
}

export function readReplayCaptions(
  body: string,
  expectedCount: number,
  durationMs: number,
): CaptionCue[] | null {
  if (body.length > maxCaptionBytes) return null;
  const normalized = body.replace(/\r\n/g, "\n");
  if (normalized !== "WEBVTT\n" && !normalized.startsWith("WEBVTT\n\n")) return null;
  const cueText = normalized.slice("WEBVTT\n".length).trim();
  const blocks = cueText ? cueText.split(/\n{2,}/) : [];
  if (blocks.length !== expectedCount) return null;

  const cues: CaptionCue[] = [];
  for (const block of blocks) {
    const [timing, text, extra] = block.split("\n");
    const parts = timing.split(" --> ");
    if (
      parts.length !== 2 ||
      !text ||
      extra !== undefined ||
      /[<>&\p{Cc}\p{Bidi_Control}]|-->/u.test(text)
    ) {
      return null;
    }
    const startMs = captionTime(parts[0]);
    const endMs = captionTime(parts[1]);
    if (
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < (cues.at(-1)?.endMs ?? 0) ||
      endMs <= startMs ||
      endMs > durationMs
    ) {
      return null;
    }
    cues.push({ startMs, endMs, text });
  }
  return cues;
}

export function captionAt(cues: readonly CaptionCue[], seconds: number) {
  const milliseconds = seconds * 1000;
  return cues.find((cue) => cue.startMs <= milliseconds && milliseconds < cue.endMs)?.text ?? "";
}

type MediaFailure = "cancelled" | "denied" | "expired" | "limited" | "unavailable";
type PlaybackSession = {
  source: { uri: string; headers: Record<string, string>; useCaching: false };
  captions: CaptionCue[];
  deadline: number;
};

export type PlaybackResult = { kind: MediaFailure } | ({ kind: "ready" } & PlaybackSession);

function replaySiblingUrl(
  { uri, headers }: PlaybackSession["source"],
  resource: "thumbnail" | "played",
) {
  const url = uri.replace(/\/video$/, `/${resource}`);
  if (
    url === uri ||
    url.length > 2048 ||
    !/^https:\/\/(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::\d{1,5})?\/api\/replay\/[\w-]{1,256}\/video$/.test(
      uri,
    ) ||
    !/^Bearer [\w.-]{1,8192}$/.test(headers.Authorization ?? "") ||
    !/^[\w-]{1,256}$/.test(headers["x-storytime-playback-id"] ?? "")
  )
    return null;
  return url;
}

export function replayThumbnailUrl(source: PlaybackSession["source"]) {
  return replaySiblingUrl(source, "thumbnail");
}

export type PlaybackReportTransport = {
  reportPlayed?(
    id: string,
    url: string,
    authorization: string,
    playbackId: string,
  ): Promise<boolean>;
  cancel(id: string): void;
};

export async function reportReplayPlayback(
  { source, deadline }: PlaybackSession,
  transport: PlaybackReportTransport | null,
  signal: AbortSignal,
): Promise<boolean> {
  const url = replaySiblingUrl(source, "played");
  const remaining = deadline - performance.now();
  const post = transport?.reportPlayed;
  if (
    !url ||
    !transport ||
    typeof post !== "function" ||
    signal.aborted ||
    !Number.isFinite(remaining) ||
    remaining <= 0
  ) {
    return false;
  }

  const id = "played_" + ++playbackReportSequence;
  return new Promise<boolean>((resolve) => {
    const finish = (accepted: boolean) => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      resolve(accepted);
    };
    const cancel = () => {
      finish(false);
      try {
        transport.cancel(id);
      } catch {
        // The optional report still settles locally if the bridge has shut down.
      }
    };
    const timeout = setTimeout(cancel, Math.min(remaining, playbackReportTimeoutMs));
    signal.addEventListener("abort", cancel, { once: true });
    try {
      void post
        .call(
          transport,
          id,
          url,
          source.headers.Authorization,
          source.headers["x-storytime-playback-id"],
        )
        .then(
          (accepted) =>
            finish(accepted === true && !signal.aborted && performance.now() < deadline),
          () => finish(false),
        );
    } catch {
      finish(false);
    }
  });
}

export function replayThumbnailUri(value: unknown) {
  const limit = 262144;
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(limit / 3) * 4 ||
    value.length % 4 !== 0 ||
    !value.startsWith("/9j/") ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding <= limit ? "data:image/jpeg;base64," + value : null;
}

export function playbackRenewalDelay(deadline: number, monotonicNow: number) {
  return Math.max(0, deadline - monotonicNow - renewalLeadMs);
}

function responseFailure(response: Response, requestUrl: string): MediaFailure | null {
  if (response.redirected || (response.url && response.url !== requestUrl)) return "unavailable";
  switch (response.status) {
    case 200:
      return null;
    case 401:
      return "expired";
    case 403:
    case 404:
      return "denied";
    case 429:
      return "limited";
    default:
      return "unavailable";
  }
}

export async function openPrivateReplay(input: {
  chapterId: string;
  replay: NonNullable<ChapterVaultEntry["replay"]>;
  getBearer: () => Promise<string | null>;
  signal: AbortSignal;
  apiBaseUrl?: string;
  allowLoopback?: boolean;
  fetch?: typeof fetch;
  monotonicNow?: () => number;
}): Promise<PlaybackResult> {
  const base = normalizeReverificationApiBaseUrl(input.apiBaseUrl);
  const chapterId = readChapterAddress(input.chapterId);
  if (!base || !chapterId || (!input.allowLoopback && !base.startsWith("https://"))) {
    return { kind: "unavailable" };
  }
  if (!input.replay.canPlay) return { kind: "denied" };
  if (input.signal.aborted) return { kind: "cancelled" };

  const route = `${base}/api/replay/${chapterId}`;
  const request = input.fetch ?? fetch;
  const monotonicNow = input.monotonicNow ?? (() => performance.now());
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timeout = setTimeout(cancel, requestTimeoutMs);
  input.signal.addEventListener("abort", cancel, { once: true });
  const options = {
    signal: controller.signal,
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
  } as const;

  try {
    // Clerk token refresh has no AbortSignal parameter.
    const token = await Promise.race([
      input.getBearer(),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("replay_cancelled")), {
          once: true,
        });
      }),
    ]);
    if (controller.signal.aborted) throw new Error("replay_cancelled");
    if (!token || !/^[\w.-]{1,8192}$/.test(token)) return { kind: "expired" };
    const authorization = `Bearer ${token}`;
    const sentAt = monotonicNow();
    const issued = await request(`${route}/session`, {
      ...options,
      method: "POST",
      headers: { Authorization: authorization },
    });
    const issueFailure = responseFailure(issued, `${route}/session`);
    if (issueFailure) return { kind: issueFailure };
    if (!/^application\/json(?:;|$)/i.test(issued.headers.get("content-type") ?? "")) {
      return { kind: "unavailable" };
    }
    const grantBody: unknown = await issued.json();
    if (typeof grantBody !== "object" || !grantBody || !("playbackId" in grantBody)) {
      return { kind: "unavailable" };
    }
    const { playbackId, ...remaining } = grantBody;
    const grant = chapterPlaybackGrantSchema.safeParse({ ...remaining, grantId: playbackId });
    const date = issued.headers.get("date");
    const serverTime = date === null ? NaN : Date.parse(date);
    if (
      !grant.success ||
      !Number.isFinite(serverTime) ||
      new Date(serverTime).toUTCString() !== date
    ) {
      return { kind: "unavailable" };
    }
    // The HTTP Date omits milliseconds. Include its full rounding allowance and charge all
    // time since the request was sent against the grant, independent of the device wall clock.
    const lifetime = Math.min(grant.data.expiresAt - serverTime - 1_000, CHAPTER_PLAYBACK_TTL_MS);
    const deadline = sentAt + lifetime;
    if (deadline - monotonicNow() <= minimumPlaybackWindowMs) return { kind: "expired" };
    if (controller.signal.aborted) throw new Error("replay_cancelled");

    const headers = { Authorization: authorization, "x-storytime-playback-id": grant.data.grantId };
    const videoUrl = `${route}/video`;
    const video = await request(videoUrl, { ...options, method: "HEAD", headers });
    const videoFailure = responseFailure(video, videoUrl);
    if (videoFailure) return { kind: videoFailure };
    if (video.headers.get("content-type") !== "video/mp4") return { kind: "unavailable" };

    let captions: CaptionCue[] = [];
    if (input.replay.captionCueCount > 0) {
      if (controller.signal.aborted) throw new Error("replay_cancelled");
      const captionsUrl = `${route}/captions`;
      const response = await request(captionsUrl, { ...options, headers });
      const captionFailure = responseFailure(response, captionsUrl);
      if (captionFailure) return { kind: captionFailure };
      const contentType = response.headers.get("content-type") ?? "";
      const length = Number(response.headers.get("content-length"));
      if (
        !/^text\/vtt(?:;|$)/i.test(contentType) ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > maxCaptionBytes
      ) {
        return { kind: "unavailable" };
      }
      const parsed = readReplayCaptions(
        await response.text(),
        input.replay.captionCueCount,
        input.replay.durationMs,
      );
      if (!parsed) return { kind: "unavailable" };
      captions = parsed;
    }

    if (controller.signal.aborted) throw new Error("replay_cancelled");
    if (deadline - monotonicNow() <= minimumPlaybackWindowMs) return { kind: "expired" };
    return {
      kind: "ready",
      source: { uri: videoUrl, headers, useCaching: false },
      captions,
      deadline,
    };
  } catch {
    return { kind: input.signal.aborted ? "cancelled" : "unavailable" };
  } finally {
    clearTimeout(timeout);
    input.signal.removeEventListener("abort", cancel);
  }
}
