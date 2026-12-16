# Chapter media operations runbook

`POST /api/internal/chapter-media` is the development/test-only, service-only transport that
connects the isolated chapter permissions and chapter track egress adapters to an authenticated
caller. Before this route existed, both adapters shipped with no reachable caller: no route, Convex
action, worker or UI could invoke them. This boundary closes that transport gap only.

It is **provider mechanics**, not recording authority:

- **Permissions** (`activate`, `revoke`) changes camera/microphone/subscription capability on two
  already-connected chapter participants, by exact provider SID. It never signs a token, changes a
  join grant, creates a room, starts egress or advances chapter state.
- **Track egress** (`start`, `observe`, `stop`, `reconcile`) owns one explicitly bound published
  track segment and writes pass-through media to the private local bucket. It never starts
  RoomComposite/Participant/TrackComposite/Web/auto egress, captures the lobby or verifies media.

A `200` is never evidence that recording started, that media exists, that media is playable, or
that a chapter/replay is ready. The media worker alone verifies downloaded media; every egress
result says `media: "unverified"`.

Route:
[`apps/web/app/api/internal/chapter-media/route.ts`](../../apps/web/app/api/internal/chapter-media/route.ts).
Contract and result validation:
[`apps/web/app/api/internal/chapter-media/contract.ts`](../../apps/web/app/api/internal/chapter-media/contract.ts).
Adapters:
[`chapter-permissions/provider.ts`](../../apps/web/app/api/internal/chapter-permissions/provider.ts)
and
[`chapter-egress/provider.ts`](../../apps/web/app/api/internal/chapter-egress/provider.ts).
Their contracts are documented in [chapter-room.md](chapter-room.md) and
[chapter-egress.md](chapter-egress.md).

This route does not persist state, derive authority, evaluate consent/recording acceptance,
enqueue work, update a call/chapter version or expose a UI action. No Convex action and no UI
currently calls it.

## Environment names

Names only. Set values through the uncommitted local environment or the approved deployment secret
store; never print, commit, paste or log a value. The route returns `404` unless `APP_ENV` is
`development` or `test`.

| Name                             | Required    | Notes                                                                                                                                                     |
| -------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                        | yes         | `development` or `test`; any other value returns `404 not_found`.                                                                                         |
| `STORYTIME_CHAPTER_MEDIA_SECRET` | yes         | Dedicated server-only service secret shared only by web and Convex. 32-256 printable ASCII bytes, distinct from every other credential in `.env.example`. |
| `LIVEKIT_URL`                    | yes         | `wss://` (or loopback `ws://`); no path, query, fragment, user or password.                                                                               |
| `LIVEKIT_API_KEY`                | yes         | Provider credential; never sent to a client.                                                                                                              |
| `LIVEKIT_API_SECRET`             | yes         | Provider credential; never sent to a client.                                                                                                              |
| `LOCAL_S3_ENDPOINT`              | egress only | MinIO/S3-compatible endpoint. `https://` anywhere, or `http://` only for loopback; no path, query, fragment or user.                                      |
| `LOCAL_S3_ACCESS_KEY`            | egress only | Private bucket credential; supplied only inside the provider start request, never logged or returned.                                                     |
| `LOCAL_S3_SECRET_KEY`            | egress only | Private bucket credential; supplied only inside the provider start request, never logged or returned.                                                     |
| `LOCAL_S3_BUCKET`                | egress only | Private, non-public bucket. Buckets must deny public read and object listing.                                                                             |

Permission operations do not require any object-storage configuration. A partial or malformed
environment fails closed with `503`; there is no mock, default or alternate provider fallback. The
media secret is compared in constant time and is rejected when it equals any LiveKit, Clerk, lobby,
chapter-room, reverification, VPC, billing, or local-storage secret.

## Request contract

Every request is a same-origin server-to-server `POST`:

- `Authorization: Bearer <STORYTIME_CHAPTER_MEDIA_SECRET>` (constant-time compared);
- `Content-Type: application/json` (optional UTF-8 charset); at most 4096 body bytes;
- no browser `Origin` or `Sec-Fetch-Site` header;
- one strict JSON object; unknown operations, arguments and extra fields are rejected.

The route accepts exactly six operations:

```json
{ "operation": "activate", "input": { "binding": { }, "remoteParticipantSid": "PA_...", "childParticipantSid": "PA_..." } }
{ "operation": "revoke",   "input": { "binding": { }, "remoteParticipantSid": "PA_...", "childParticipantSid": "PA_..." } }
{ "operation": "start",     "input": { "chapter": { }, "participantSid": "PA_...", "role": "remote", "source": "microphone", "trackSid": "TR_...", "segmentIndex": 0 } }
{ "operation": "reconcile", "input": { "chapter": { }, "participantSid": "PA_...", "role": "remote", "source": "microphone", "trackSid": "TR_...", "segmentIndex": 0 } }
{ "operation": "observe",   "input": { "chapter": { }, "participantSid": "PA_...", "role": "remote", "source": "microphone", "trackSid": "TR_...", "segmentIndex": 0 }, "egressId": "EG_..." }
{ "operation": "stop",      "input": { "chapter": { }, "participantSid": "PA_...", "role": "remote", "source": "microphone", "trackSid": "TR_...", "segmentIndex": 0 }, "egressId": "EG_..." }
```

`egressId` is rejected on `start`/`reconcile` and required on `observe`/`stop`. A permissions
payload for an egress operation, or the reverse, is rejected before a provider client is
constructed.

### Binding

Permissions operations consume the exact `VerifiedChapterRoomBinding` already persisted by Convex:

```json
{
  "environment": "test",
  "callId": "<opaque id>",
  "chapterId": "<opaque id>",
  "authorityRevision": 2,
  "chapterRoomName": "st-chapter-test-<40 hex>",
  "remoteParticipantId": "chapter-remote-<40 hex>",
  "childParticipantId": "chapter-child-<40 hex>",
  "supervisorParticipantId": "nearby-<opaque>",
  "roomSid": "<provider room SID>"
}
```

`roomSid` and `authorityRevision` are mandatory. The two participant SIDs must be the exact
provider SIDs observed for those identities, must differ, and are re-checked by the adapter against
the live provider roster.

Egress operations consume the exact `ChapterEgressSegmentBinding`: the same verified chapter
binding under `chapter`, plus `participantSid`, `role` (`remote` | `child`), `source`
(`microphone` | `camera`), `trackSid` and an append-only `segmentIndex` (`0..999`). `role` selects
exactly one committed chapter identity; the adapter rejects a track owned by the other participant,
an unpublished/replaced track, a type/source mismatch, screen-share/unknown sources, a different
room SID, a non-canonical room name/environment and an out-of-range index.

## Successful responses

A success is exactly `{ "operation": <operation>, "result": <validated result> }`. The route
independently re-validates every provider result against the request before returning it; a
mismatch is `503`, never a partial success. Identities are omitted from result bodies.

`activate`:

```json
{
  "operation": "activate",
  "result": {
    "chapterRoomName": "st-chapter-test-<40 hex>",
    "roomSid": "<provider room SID>",
    "participants": [
      {
        "role": "remote",
        "sid": "PA_...",
        "changed": true,
        "canPublish": true,
        "canSubscribe": true,
        "canPublishSources": ["camera", "microphone"]
      },
      {
        "role": "child",
        "sid": "PA_...",
        "changed": true,
        "canPublish": true,
        "canSubscribe": true,
        "canPublishSources": ["camera", "microphone"]
      }
    ]
  }
}
```

The route rejects any activation result that widened an unmanaged capability (`canPublishData`,
`recorder`, `agent`, metadata, metrics, hidden) or granted a source other than camera/microphone.
`changed: false` means that participant already held the canonical grant; the operation is
idempotent.

`revoke`:

```json
{
  "operation": "revoke",
  "result": {
    "chapterRoomName": "st-chapter-test-<40 hex>",
    "roomSid": "<provider room SID>",
    "roomState": "active",
    "participants": [
      {
        "role": "remote",
        "sid": "PA_...",
        "present": true,
        "sidMatched": true,
        "changed": true
      },
      {
        "role": "child",
        "sid": "PA_...",
        "present": true,
        "sidMatched": true,
        "changed": true
      }
    ]
  }
}
```

`roomState: "absent"` is a confirmed terminal state: the bound room no longer exists, so no
connection can retain a grant. A departed participant is reported `present: false`, `sid: null`.
`changed` may still be `true` when that connection held a grant on the initial read; presence false
and a null permission are the safety proof, not the `changed` flag. A replacement connection under
the same chapter identity is still de-escalated and reported `sidMatched: false`; the route verifies
that its chapter media capability is denied.

Egress `start`, `observe` and `stop` return exactly one validated observation:

```json
{
  "operation": "start",
  "result": {
    "chapterRoomName": "st-chapter-test-<40 hex>",
    "roomSid": "<provider room SID>",
    "egressId": "EG_...",
    "role": "remote",
    "source": "microphone",
    "participantSid": "PA_...",
    "trackSid": "TR_...",
    "segmentIndex": 0,
    "objectKeyPrefix": "chapter-egress/v1/test/remote-microphone/<64 hex>",
    "outputPath": "chapter-egress/v1/test/remote-microphone/<64 hex>-<attempt>-{time}",
    "objectKey": null,
    "phase": "requested",
    "media": "unverified",
    "file": null
  }
}
```

- `objectKeyPrefix` is derived by the adapter from the binding; it is not caller-selectable.
- `outputPath` is the requested private path and may still contain the provider `{time}` template
  token.
- `objectKey` is a bucket-relative private key and is populated only when the provider reports a
  file result. Provider `location`/object URLs are validated away and never returned.
- `media` is always `"unverified"`. `file` is provider metadata only, not decodability or sync
  proof.
- `phase` is the provider lifecycle: `requested` (starting), `active`, `stopping`, `stopped`,
  `failed`. A `stop` response of `requested`/`active` means provider-confirmed still-live state,
  not stopped.

`reconcile` returns provider-listing evidence only:

```json
{
  "operation": "reconcile",
  "result": {
    "state": "absent",
    "evidence": "provider-listing",
    "chapterRoomName": "st-chapter-test-<40 hex>",
    "role": "remote",
    "source": "microphone",
    "trackSid": "TR_...",
    "segmentIndex": 0
  }
}
```

`state: "absent"` means no matching provider egress was listed. It is **not** evidence that
recording stopped, that no object exists, or that the segment failed. When present, the result is
`{ "state": "present", "observation": { ... } }` with exactly one observation.

## Status and error codes

| Status | Body error                  | Meaning                                                                                                                                                          |
| ------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid_json`              | Empty, malformed or non-UTF-8 JSON.                                                                                                                              |
| 400    | `invalid_request`           | Unknown/mismatched operation, extra field, malformed/non-canonical binding, unsafe SID/track/egress ID, out-of-range segment index. No provider client is made.  |
| 401    | `unauthorized`              | Missing, malformed or non-matching bearer credential.                                                                                                            |
| 403    | `origin_rejected`           | Browser-origin or browser-fetch metadata was present.                                                                                                            |
| 404    | `not_found`                 | `APP_ENV` is not `development` or `test`.                                                                                                                        |
| 409    | `chapter_media_conflict`    | Exact room SID/name conflict, replaced/unknown occupant, supervisor present, over-capacity room, track type/source mismatch, foreign/composite/duplicate egress. |
| 413    | `payload_too_large`         | Declared or streamed body exceeded 4096 bytes.                                                                                                                   |
| 415    | `unsupported_media_type`    | Content type was not `application/json` (optional UTF-8 charset allowed).                                                                                        |
| 503    | `chapter_media_unavailable` | Bad configuration, provider unavailable/timeout, malformed provider evidence, or an unconfirmed result. Never treated as success.                                |
| 503    | `rollback_unconfirmed`      | Activation failed and the compensating denial could not be confirmed. A live media grant may remain; do not retry as a normal failure.                           |
| 503    | `revocation_unconfirmed`    | Revocation's denial could not be confirmed. Media may still be live; do not report the chapter as de-escalated.                                                  |

No response or log contains a token, provider error text, endpoint, bucket credential, identity,
object key from another binding, signed URL or stack trace. Every response sets `cache-control:
no-store`, `x-content-type-options: nosniff` and `referrer-policy: no-referrer`.

## Caller obligations

The route is transport only. Before calling it, Convex must already have:

1. committed handoff authority and the exact `VerifiedChapterRoomBinding` (persisted provider room
   SID and committed authority revision);
2. server-derived consent and both adults' recording acceptance for the chapter;
3. confirmed that the chapter join tokens/grants are the join-only baseline, and that the two
   current provider participant SIDs match the persisted connection identities;
4. persisted the segment intent with an idempotency key, exact track SID and append-only segment
   index **before** `start`.

Sequencing and retries:

- Never call `activate` before committed handoff. Never call it for a lobby room or from a UI.
- Serialize `start` per persisted segment. The provider has no idempotency key; concurrent starts
  with no listed egress can create two private objects. A retry must `observe` or `reconcile` using
  the persisted egress ID; never create a second egress for the same segment.
- Persist the returned `egressId`, `objectKeyPrefix`, `outputPath`, phase and any file metadata.
- At chapter stop, call `stop` once per active segment; persist `stopping`/`stopped`/`failed`.
  Never treat the request's return as proof the track file exists or the chapter stopped recording.
- On `rollback_unconfirmed` or `revocation_unconfirmed`, keep the chapter recoverable and block
  publication/recording authority escalation until an operator or controlled provider read proves
  the actual grant state. Do not retry blindly.
- On `chapter_media_unavailable`, retain the persisted IDs and reconcile later. Absence of a
  listing is never converted into `stopped` or a verified object.
- Provider webhooks (not implemented here) must verify signatures and dedupe by provider event ID
  before advancing durable state.

## Activation boundary and rollback

This package adds an authenticated dev/test transport only. It does not:

- enable publication or recording, or change any join token/grant;
- call the route from Convex, a worker, a browser or mobile UI;
- persist a new state machine or advance a call/chapter version;
- run in production (`APP_ENV` guard), or use a live provider in tests.

Rollback: stop calling the route, remove/rotate `STORYTIME_CHAPTER_MEDIA_SECRET` (a partial
rotation surfaces as `401` and does not weaken authentication), stop any listed active segment
egresses through the adapter, preserve provider egress IDs and partial private objects for
reconciliation, and do not mark any chapter ready or media verified. Rotate LiveKit and local
bucket credentials independently if exposure is suspected.

## Verification

Synthetic evidence only; no network, live provider project, real child data or live bucket:

```bash
corepack pnpm --filter @storytime/web exec vitest run \
  tests/chapter-media-route.test.ts \
  tests/chapter-permissions.test.ts \
  tests/chapter-egress.test.ts
```

`tests/chapter-media-route.test.ts` runs the real route and both real adapters with synthetic SDK
doubles. It covers production/config fail-closed behavior, the dedicated-secret collision matrix,
browser-origin/auth/content-type/body bounds, all six operations and operation/input mismatches,
activation/idempotency/compensation/replaced connections, revocation/absent room/replacement
connection, both roles and audio/video egress, private object keys, ambiguous start/stop
reconciliation, duplicate/foreign/composite egress, provider timeouts with controlled timers,
redaction, result-contract violations and server-only source checks.

A green unit run is not production release evidence. Any production activation additionally
requires the recording state machine, durable segment ledger, verified/deduplicated egress
webhooks, a recovery worker, private-bucket/media-gateway proof, and an approved synthetic
provider integration run.
