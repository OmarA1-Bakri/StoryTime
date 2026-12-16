import type {
  ChapterVaultEntry,
  ChapterVaultPage,
  ChapterVaultScope,
  ChapterVaultStorage,
} from "@storytime/validators/src/chapterVault";
import type { ChapterDeletionStatus } from "@storytime/validators/src/chapterDeletion";

export type Entry = ChapterVaultEntry;
export type Selection = { chapterId?: string; scope?: ChapterVaultScope; cursor?: string };
export type Snapshot =
  | { kind: "loading" | "denied" | "unavailable" }
  | { kind: "detail"; entry: Entry }
  | { kind: "deletion"; status: ChapterDeletionStatus }
  | {
      kind: "list";
      scope?: ChapterVaultScope;
      scopes: ChapterVaultScope[];
      page?: ChapterVaultPage;
      storage?: ChapterVaultStorage;
    };

export type DeletionResult =
  | Extract<Snapshot, { kind: "deletion" }>
  | {
      kind:
        | "denied"
        | "unavailable"
        | "uncertain"
        | "invalid"
        | "call_unavailable"
        | "recent_auth"
        | "rate_limited"
        | "cancelled";
    };

export function reconcileDeletion(previous: Snapshot | undefined, next: Snapshot): Snapshot {
  if (previous?.kind === "deletion" && next.kind === "deletion") {
    return previous.status.status === "completed" ||
      previous.status.updatedAt > next.status.updatedAt
      ? previous
      : next;
  }
  if (
    next.kind === "detail" &&
    next.entry.status !== "DELETING" &&
    (previous?.kind === "deletion" ||
      (previous?.kind === "detail" && previous.entry.status === "DELETING"))
  ) {
    return previous;
  }
  return next;
}

// Poll serially so a late read can never overwrite a denial, retry or navigation.
export function watchVault(read: () => Promise<Snapshot>, publish: (value: Snapshot) => void) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  async function refresh() {
    const result = await read().catch((): Snapshot => ({ kind: "unavailable" }));
    if (stopped) return;
    publish(result);
    if (
      !stopped &&
      (result.kind === "list" ||
        result.kind === "detail" ||
        (result.kind === "deletion" && result.status.status !== "completed"))
    ) {
      timer = setTimeout(refresh, result.kind === "list" ? 15000 : 5000);
    }
  }
  void refresh();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// Vault rotates at 30s. Leave room for the 10s request timeout and never
// immediately retry a response that has already entered the renewal window.
const renewBeforeMs = 15_000;
const minimumLifetimeMs = 18_000;

export type PlaybackGrant = { deadline: number };

// A successful renewal replaces only the cookie. Keep the current player and playhead.
export function watchPlayback(
  base: string,
  onReady: () => void,
  onFailure: (denied: boolean) => void,
  onGrantChange?: (grant: PlaybackGrant | null) => void,
) {
  let active = false;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  async function renew() {
    onGrantChange?.(null);
    try {
      const started = performance.now();
      const response = await fetch(base + "/session", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      });
      if (controller.signal.aborted) return;
      if (!response.ok) return onFailure([401, 403].includes(response.status));
      const { expiresAt } = await response.json();
      if (controller.signal.aborted) return;
      const date = response.headers.get("Date");
      const serverTime = Date.parse(date ?? "");
      if (
        !Number.isFinite(serverTime) ||
        new Date(serverTime).toUTCString() !== date ||
        !Number.isSafeInteger(expiresAt)
      )
        return onFailure(false);
      // HTTP Date truncates subsecond precision. Charge the whole round trip,
      // including body decoding, without consulting the device wall clock.
      const receivedAt = performance.now();
      const elapsed = Math.ceil(receivedAt - started);
      const lifetime = expiresAt - serverTime - 1000;
      const remaining = lifetime - elapsed;
      if (
        !Number.isSafeInteger(elapsed) ||
        elapsed < 0 ||
        lifetime > 300_000 ||
        remaining < minimumLifetimeMs
      )
        return onFailure(false);
      onGrantChange?.({ deadline: receivedAt + remaining });
      if (!active) {
        active = true;
        onReady();
      }
      timer = setTimeout(renew, remaining - renewBeforeMs);
    } catch {
      if (!controller.signal.aborted) onFailure(false);
    }
  }
  void renew();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
