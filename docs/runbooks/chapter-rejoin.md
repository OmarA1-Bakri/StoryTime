# Chapter rejoin verification runbook

`POST /api/internal/chapter-rejoin` is the development/test-only, service-only, **read-only**
boundary that confirms the exact live chapter room a bound device may rejoin after losing its signed
session. It is not a client API and it issues no authority.

`chapter-room:verify` cannot serve recovery: it is the pre-join preparation check and deliberately
rejects an actively recording room and any active egress. A chapter that is `ACTIVE` or
`RECONNECTING` is expected to be recording, with the remaining peer still present, so recovery needs
the opposite provider evidence. This route owns only that separate read path. Convex derives and
persists the current binding, role, peer participant SID and persisted egress IDs; the route re-validates
that projection against LiveKit and returns success only when provider state still matches it.

The adapter contract is defined by
[`apps/web/app/api/internal/chapter-rejoin/provider.ts`](../../apps/web/app/api/internal/chapter-rejoin/provider.ts);
the handler is
[`apps/web/app/api/internal/chapter-rejoin/route.ts`](../../apps/web/app/api/internal/chapter-rejoin/route.ts).

The route/adapter does **not**:

- create, verify, discard or shut down a room;
- start, stop, mutate or reconcile egress, or capture media;
- sign a token, grant or revoke a participant role, change publication permissions or start a track;
- evaluate consent, entitlement, chapter access or the call state machine;
- change recording, chapter, call, handoff or renewal authority;
- return `ACTIVE` or make a device current. Convex owns the `RECONNECTING` transition, the ≤60s
  window, `chapterAccess:authorize` rechecks and the final `ACTIVE` decision.

## Environment names

Names only; set values through the uncommitted local environment or the approved deployment secret
store. Never print, commit, or paste a value.

| Name                            | Required | Notes                                                                                                                                         |
| ------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                       | yes      | Must be `development` or `test`. Any other value returns 404; the route never operates in production.                                         |
| `STORYTIME_CHAPTER_ROOM_SECRET` | yes      | Same server-only service secret as chapter-room. 32-256 printable ASCII bytes, distinct from every other credential including lobby shutdown. |
| `LIVEKIT_URL`                   | yes      | `wss://` (or loopback `ws://localhost` / `ws://127.0.0.1` only); no path, query, fragment, user, or password.                                 |
| `LIVEKIT_API_KEY`               | yes      | Provider credential; never sent to a client.                                                                                                  |
| `LIVEKIT_API_SECRET`            | yes      | Provider credential; never sent to a client.                                                                                                  |

The service secret must not equal `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `CLERK_SECRET_KEY`,
`CLERK_SYNC_SECRET`, `CLERK_WEBHOOK_SIGNING_SECRET`, `STORYTIME_LOBBY_SHUTDOWN_SECRET`,
`STORYTIME_REAUTH_SECRET`, `VPC_WEBHOOK_SECRET`, `VPC_PROVIDER_API_KEY`,
`REVENUECAT_WEBHOOK_SECRET`, `STRIPE_SECRET_KEY`, or `STRIPE_WEBHOOK_SECRET`; the route fails
closed with 503 rather than reuse a credential across boundaries. Rotate the web and Convex copies
together. A partial rotation surfaces as 401 and does not weaken authentication; there is no cookie,
session, or anonymous fallback.

## Request contract

Every request is a same-origin server-to-server `POST` with:

- `Authorization: Bearer <STORYTIME_CHAPTER_ROOM_SECRET>` (constant-time compared);
- `Content-Type: application/json`; at most 4096 body bytes;
- no browser `Origin` or `Sec-Fetch-Site` header;
- JSON exactly `{ operation, binding, role, peerSid, egressIds }`.

```json
{
  "operation": "rejoin",
  "binding": {
    "environment": "test",
    "callId": "<opaque id>",
    "chapterId": "<opaque id>",
    "authorityRevision": 2,
    "chapterRoomName": "st-chapter-test-<40 hex>",
    "remoteParticipantId": "chapter-remote-<40 hex>",
    "childParticipantId": "chapter-child-<40 hex>",
    "supervisorParticipantId": "nearby-<opaque>",
    "roomSid": "<provider room SID>"
  },
  "role": "remote",
  "peerSid": "PA_<provider participant SID>",
  "egressIds": ["EG_<provider egress id>", "EG_<provider egress id>"]
}
```

- `binding` is the exact persisted `VerifiedChapterRoomBinding`; `roomSid` is mandatory and
  `authorityRevision` is the committed handoff revision, never the live call revision.
- `role` is the **returning** device role. The adapter derives the returning identity and the
  expected peer identity from the binding; no identity is accepted from a caller.
- `peerSid` is the provider participant SID persisted for the expected peer, or `null` when the
  persisted evidence expects no peer. A present peer without a matching persisted SID is a conflict.
- `egressIds` is the deduplicated set of single-track egress IDs persisted for the current recording
  segments, at most four, unique, `EG_`-prefixed. It is not the full segment history. It may include
  the just-ended egress of the disconnected returning device: a persisted ID need not still be active.
  Every **active** egress must still be in this set. Do not pad or invent IDs.

A successful response is exactly:

```json
{ "operation": "rejoin", "chapterRoomName": "st-chapter-test-<40 hex>", "roomSid": "<same SID>" }
```

It is emitted only after the adapter has read the exact room, participants and active egress and all
of the following hold:

1. exactly one provider room matches the canonical name; its SID equals the persisted SID; its
   `maxParticipants` is the two-person chapter cap; reported participant counts agree; and
   `activeRecording` is a boolean if present. `activeRecording: true` is expected and is **not** a
   rejection reason on this path.
2. the returning identity is absent. The returning role's identity must never still be reported by
   the provider.
3. the only permitted participant is the expected peer identity, up to the two-person cap, with a
   unique identity and participant SID equal to `peerSid`. The departed supervisor, an unknown
   participant, a third participant, duplicate identities or SIDs, and a peer when `peerSid` is
   `null` are conflicts. Zero participants is allowed (both devices may be temporarily absent).
4. published tracks on the peer are only one microphone-audio and one camera-video track, with
   unique `TR_` SIDs. Screen-share, screen-share audio, data, unknown sources and more than two
   tracks are foreign publications and are rejected.
5. every active egress (`active: true`) is a **single-track** egress (`request.case === "track"`)
   for the exact room, with a unique `EG_` ID and unique `TR_` track ID, and every active egress ID
   is one of the persisted `egressIds`. Room composite, participant, track-composite and web egress
   are conflicts. A persisted egress that is no longer active is expected after the returning device
   lost its tracks and is not a conflict. It is also **not** proof that recording stopped, that a
   track file exists, or that the segment failed: recording/segment reconciliation owns that
   judgment, and this route never converts listing absence into a recording-stop claim. An
   `activeRecording` room with no active egress is a conflict because recording cannot be attributed
   to persisted chapter egress.

The provider read is bounded at 5,000 ms per call and a synthetic test may inject a shorter bound.
There is no unverified success path, no fallback to a different room, no creation, no deletion and no
provider mutation of any kind. A timeout is unknown state, not success.

| Status | Body error                   | Meaning                                                                                                                                      |
| ------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid_json`               | Body was not valid bounded UTF-8 JSON.                                                                                                       |
| 400    | `invalid_request`            | Schema or cross-field projection failure; no provider client was constructed.                                                                |
| 401    | `unauthorized`               | Missing, malformed, or non-matching bearer credential.                                                                                       |
| 403    | `origin_rejected`            | Browser-origin or browser-fetch metadata was present.                                                                                        |
| 404    | `not_found`                  | `APP_ENV` is not `development` or `test`.                                                                                                    |
| 409    | `room_conflict`              | Absent/changed/duplicate room, SID mismatch, wrong occupancy or tracks, unknown or duplicate active egress, or a non-track/composite egress. |
| 413    | `payload_too_large`          | Declared or streamed body exceeded the bound.                                                                                                |
| 415    | `unsupported_media_type`     | Content type was not `application/json` (optional UTF-8 charset allowed).                                                                    |
| 503    | `chapter_rejoin_unavailable` | Bad configuration, provider unavailable/timeout, or malformed/ambiguous provider evidence. Never success.                                    |

## Recovery

1. **404** — correct `APP_ENV` for the environment being exercised. Do not enable this route in
   production to work around the response.
2. **401** — reconcile the exact secret in the web and Convex environments; confirm the caller sends
   one `Bearer` token with no extra whitespace. Do not add a session/cookie fallback.
3. **403** — call from the Convex server action. Do not disable the origin/fetch-metadata rejection.
4. **400** — re-derive the binding, role, peer SID and egress IDs from persisted evidence. Confirm
   the room-name environment matches `APP_ENV`, `roomSid` is the persisted SID, the role is the
   returning device, and `egressIds` is the deduplicated current segment set. Never hand-edit a room
   name, SID, participant SID or egress ID.
5. **409** — provider state disagrees with persisted evidence. Do not delete, recreate or overwrite
   the room. Inspect the exact canonical room name with authorized LiveKit tooling: confirm the SID,
   whether the returning identity is still connected, whether an unknown participant or track is
   present, and whether a composite/foreign egress is recording. Reconcile through the Convex
   recording/segment and authority state. A changed SID or an unknown occupant is not a reason to
   start a replacement room.
6. **503** — confirm all environment names above are valid and provider connectivity is healthy.
   Re-run once with the same persisted evidence; this read is idempotent. If it persists, reconcile
   the segment webhook/egress and provider state before any further attempt. Never add an
   unpersisted egress ID to force success and never retry against a different room.
7. **No rejoin after repeated failure** — keep the call `RECONNECTING` only within its fixed ≤60s
   window and let the existing expiry/ending policy run. Do not extend the window, issue a fallback
   token, downgrade recording permission, or return `ACTIVE` without the established current-signed
   presence and renewed-permission checks. The 200 response only proves the provider room evidence;
   it does not prove signed presence or chapter authority.

## Boundaries and verification

The route constructs only the room/participant/egress read clients and never a token, grant, egress
start/stop or delete path. It logs no request body, secret, provider error, participant/room/egress
value, token or signed URL. Observability lives in the Convex command/audit path (opaque IDs and
outcomes only).

LiveKit exposes no conditional or atomic multi-read. The three reads are individually bounded, but a
participant or egress can still change between them and after the final read. A 200 therefore
reflects provider evidence at read time, not a lease. The caller's post-200 access and signed-presence
recheck remains the authority gate; a race is resolved by the next bounded attempt, never by
extending the rejoin window or weakening recording permission.

Focused evidence:

```bash
corepack pnpm --filter @storytime/web exec vitest run \
  tests/chapter-rejoin-route.test.ts \
  tests/chapter-room-provider.test.ts \
  tests/chapter-room-route.test.ts
```

The suite uses synthetic LiveKit SDK doubles under controlled time and requires no live provider
call or real family data. A green unit run is not production release evidence; release proof still
requires the full workspace gates and an approved synthetic provider run.
