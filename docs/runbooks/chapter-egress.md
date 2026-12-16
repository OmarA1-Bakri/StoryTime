# Chapter track egress adapter runbook

`apps/web/app/api/internal/chapter-egress/provider.ts` is a development/test-only, server-only
adapter around the LiveKit SDK Track Egress API. It starts, observes, stops and reconciles **one
authorized track segment at a time** and writes pass-through media to the private local MinIO
bucket. It is not wired to an HTTP route, Convex action, job or UI yet; no call path imports it, so
it has no reachable endpoint and cannot activate recording.

It does **not**:

- create, prepare, discard or grant access to a chapter room;
- sign tokens, change participant grants or touch the join path;
- start RoomComposite, Participant, TrackComposite, Web, HLS or auto egress;
- capture the adult lobby or any track that is not an explicitly bound, published chapter track;
- expose bucket credentials, provider locations, signed URLs or public URLs;
- claim that media is stored, decodable, synchronized, checksummed or verified.

The adapter contract is defined by
[`apps/web/app/api/internal/chapter-egress/provider.ts`](../../apps/web/app/api/internal/chapter-egress/provider.ts).
The chapter room boundary it consumes is defined by
[`apps/web/app/api/livekit/chapter/provider.ts`](../../apps/web/app/api/livekit/chapter/provider.ts)
and documented in [chapter-room.md](chapter-room.md).

## Environment names

Names only. Set values through the uncommitted local environment or the approved deployment secret
store; never print, commit, paste or log a value. This adapter must only run with `APP_ENV` set to
`development` or `test`.

| Name                  | Required | Notes                                                                                                                |
| --------------------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`             | yes      | `development` or `test`. Any other value makes configuration unreadable; the adapter never operates in production.   |
| `LIVEKIT_URL`         | yes      | `wss://` (or loopback `ws://`); no path, query, fragment, user or password.                                          |
| `LIVEKIT_API_KEY`     | yes      | Provider credential; never sent to a client.                                                                         |
| `LIVEKIT_API_SECRET`  | yes      | Provider credential; never sent to a client.                                                                         |
| `LOCAL_S3_ENDPOINT`   | yes      | MinIO/S3-compatible endpoint. `https://` anywhere, or `http://` only for loopback; no path, query, fragment or user. |
| `LOCAL_S3_ACCESS_KEY` | yes      | Private bucket credential supplied only in the egress request; never logged or returned.                             |
| `LOCAL_S3_SECRET_KEY` | yes      | Private bucket credential supplied only in the egress request; never logged or returned.                             |
| `LOCAL_S3_BUCKET`     | yes      | Private, non-public bucket (`storytime-dev` locally). Buckets must deny public access and object listing.            |

These names are repository-local storage names, not `R2_*` production names. The requested object
storage uses force-path-style addressing so local MinIO works. Rotate the LiveKit and MinIO
credentials independently. A malformed or partially configured environment makes
`readLiveKitChapterEgressConfig` return `null`; callers must refuse to start egress rather than
fall back to another storage system or a mock.

## Segment binding

Every operation requires the full, explicit segment binding. Convex derives and persists it; the
adapter only consumes and re-validates it.

```ts
type ChapterEgressSegmentBinding = {
  chapter: VerifiedChapterRoomBinding; // includes persisted roomSid and committed authorityRevision
  participantSid: string; // provider SID, e.g. PA_...
  role: "remote" | "child";
  source: "microphone" | "camera";
  trackSid: string; // exact published provider track SID, e.g. TR_...
  segmentIndex: number; // 0..999, append-only per role/source replacement history
};
```

`role` selects exactly one of the committed chapter identities:
`remote` → `chapter.remoteParticipantId`, `child` → `chapter.childParticipantId`. The adapter
rejects a participant SID that does not match that identity, an unpublished or replaced track SID,
an audio/video type or source mismatch, screen-share/unknown sources, reused identities, an
unexpected participant in the two-person chapter room, a different room SID, a non-canonical
chapter/lobby/production room name, a non-sandbox environment, and an out-of-range segment index.
Nothing is started until the exact room and exact published track are provider-verified.

## Integration sequence (contract for the future Convex/service caller)

1. Commit recording authority and the handoff binding first. The chapter room must already be
   prepared/verified with the persisted room SID. Never call this adapter from the lobby.
2. Both adults have accepted the per-chapter recording notice and the server has derived current
   consent. This adapter does not evaluate consent; it is only safe to call after the
   server-authoritative recording state machine reaches `STARTING`.
3. Persist the segment intent (call, chapter, authority revision, room SID, participant SID,
   role, source, track SID, segment index) with an idempotency key **before** starting provider
   egress.
4. Call `startSegment(binding)`. Persist the returned `egressId`, `objectKeyPrefix`, `outputPath`,
   provider phase and any `objectKey`/file metadata. A retry must first `observeSegment` or
   `reconcileSegment` using the persisted egress ID; never create a second egress for the same
   persisted segment. Serialize starts per persisted segment (for example with the server's
   idempotency key/CAS) because the provider has no idempotency key of its own and concurrent
   starts with no listed egress would create two distinct private objects.
5. `observeSegment(binding, egressId)` is the read path. `reconcileSegment(binding)` is only for a
   missing/ambiguous response and returns provider-listing absence or exactly one present
   observation. If either detects a duplicate, it fails closed with `conflict`.
6. At chapter stop, call `stopSegment(binding, egressId)` once per active segment. Persist
   `stopping`/`stopped`/`failed`. Do **not** treat the return of a stop request as proof that the
   track file exists or that recording stopped on the chapter as a whole.
7. The media worker, not this adapter, downloads the private object, probes/decodes it, checks
   duration/sync/checksum and only then marks verified media. Until then every observation says
   `media: "unverified"`.
8. Provider webhooks (not implemented here) must verify signatures and dedupe by provider event ID
   before advancing persistent state. A missing/ambiguous webhook is recoverable; it must not mark
   the chapter ready.

## Derived private keys

The adapter derives an opaque, deterministic prefix from the binding and a unique per-attempt
output path:

```text
chapter-egress/v1/<environment>/<role>-<source>/<sha256(binding)>-<random attempt token>-{time}
```

- The SHA-256 input is the adapter domain plus call/chapter/authority/room SID/role/source/
  participant SID/track SID/segment index. No display name, email, token, signed URL or bucket
  credential is included.
- `{time}` is substituted by LiveKit with a UTC timestamp; the provider appends the correct
  container extension for the published codec. The random attempt token makes repeated attempts
  within the same second distinct, so an object is never deliberately overwritten.
- The bucket-relative object key is only exposed after the provider reports a file result. The
  provider's `location` URL is validated away and never returned. Buckets must remain private;
  playback goes through the future per-request media gateway, never an origin URL.
- A replacement publication (reconnect/device change) gets a new track SID and must use a new
  `segmentIndex`. Its object path is therefore different; prior segment history is preserved.

Deliberate limitation: the path does not include LiveKit's `{retry}` token. If the egress service
internally retries a job and rejects an explicit path without `{retry}`, the egress fails rather
than overwriting the previous attempt. The adapter does not retry the start blindly; it reconciles
the exact provider state once. This is the safe failure mode for an append-only segment ledger.

## Provider state, not media state

| Observation phase | Provider evidence              | Meaning                                                           |
| ----------------- | ------------------------------ | ----------------------------------------------------------------- |
| `requested`       | `EGRESS_STARTING`              | Provider accepted the request; not yet recording.                 |
| `active`          | `EGRESS_ACTIVE`                | Provider reports active recording.                                |
| `stopping`        | `EGRESS_ENDING`                | Provider is finalizing; not stopped.                              |
| `stopped`         | `EGRESS_COMPLETE`              | Provider reports the egress completed. Media is still unverified. |
| `failed`          | `FAILED` / `ABORTED` / `LIMIT` | Provider failure; no media claim.                                 |

`media` is always `unverified`. `objectKey` and file size/duration are provider metadata only, not
proof of decodability. The composition worker owns the transition to verified media.

`reconcileSegment` returning `{ state: "absent", evidence: "provider-listing" }` means no matching
provider egress was listed. It is **not** evidence that recording stopped, that no object exists,
or that the segment failed. `observeSegment`/`stopSegment` never infer `stopped` from absence; they
return `unavailable`. The chapter recording state must keep a recoverable state and rely on the
provider egress ID, webhooks and the worker to resolve finalization.

## Errors and retries

Failures are exactly one of `invalid`, `conflict` or `unavailable`, with a generic
`chapter_egress_provider_failure` message. No provider error text, endpoint, credential, object key
or stack detail is surfaced. Callers must map:

- `invalid`: reject the command; do not call the provider again.
- `conflict`: do not pick a winner or retry blindly; surface a recoverable recording conflict and
  reconcile through the persisted ledger/provider webhook.
- `unavailable`: bounded provider failure or ambiguous evidence; keep the recording recoverable,
  retain the persisted egress ID and retry reconciliation later, never a fresh start.

Each provider call is bounded by a 5,000 ms maximum deadline (a shorter test-only bound may be
injected). An ambiguous start is reconciled through exactly one exact-room listing; there is no
second start request. A stop transport failure is reconciled through the listing; it never returns
`stopped` without provider evidence.

## Testing

Synthetic tests only; no network, real provider project, real child data or live bucket:

```bash
corepack pnpm --filter @storytime/web exec vitest run \
  tests/chapter-egress.test.ts tests/chapter-room-provider.test.ts
```

The suite covers both roles and audio/video, wrong/foreign/reused bindings, unexpected
participants, malformed provider evidence, replacement segments, idempotent starts, duplicate
egress, non-track/composite egress rejection, ambiguous start/stop reconciliation, timeouts,
redaction and a server-only surface check.

## Activation checklist and rollback

Before any route or Convex action imports this adapter:

- complete the chapter room boundary and committed handoff authority;
- add a service-only, authenticated, same-origin/internal route with strict bounds, no browser
  origin, and a dedicated secret (not a LiveKit or storage credential);
- persist segment intent and versioned state before provider effects;
- implement verified, deduplicated egress webhooks and a recovery worker;
- prove private bucket access (no public/list access), object-key opacity and media-gateway
  authorization;
- run the synthetic two-role/two-stream matrix, then an approved synthetic LiveKit/MinIO
  integration project; production remains disabled until the recording state machine and release
  evidence require it.

Rollback: remove the future caller/route first, stop any listed active segment egresses through
the adapter, preserve provider egress IDs and partial objects for reconciliation, and do not mark
any chapter ready or verified. Revoke/rotate storage credentials if exposure is suspected.
