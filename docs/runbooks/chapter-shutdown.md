# Chapter room shutdown runbook

`POST /api/internal/chapter-shutdown` is the development/test-only, service-only boundary that
closes exactly one **completed and verified** chapter room. It exists because
`chapter-room:discard` only retires an abandoned, empty preparation: a committed handoff can leave
the exact provisioned room occupied by one or both known chapter participants when the call is
cancelled, fails, loses consent, or loses a bound device. Lobby cleanup is separate and remains
owned by `callShutdownIntents`.

The adapter contract is defined by
[`apps/web/app/api/livekit/chapter/provider.ts`](../../apps/web/app/api/livekit/chapter/provider.ts)
and the shutdown adapter in
[`apps/web/app/api/internal/chapter-shutdown/provider.ts`](../../apps/web/app/api/internal/chapter-shutdown/provider.ts);
the handler is
[`apps/web/app/api/internal/chapter-shutdown/route.ts`](../../apps/web/app/api/internal/chapter-shutdown/route.ts).
The durable Convex orchestration is
[`convex/lib/chapterShutdown.ts`](../../convex/lib/chapterShutdown.ts).

Room absence is proof of room absence only. It is never evidence that a recording stopped, that
egress ended, or that a replay is ready.

## Authority-loss ownership

A completed `chapterProvisionIntents` row (`status: COMPLETED`, `operation: verify`, exact
`roomSid`) previously had no teardown owner after provisioning finished. The following transitions
now create exactly one `chapterShutdownIntents` row **in the same Convex transaction that blocks
access**:

| Trigger    | Blocking transition                                                                                                                                                    |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cancel`   | `calls:cancel` closes the call `CANCELLED`; the call/chapter versions advance in the same transaction.                                                                 |
| `fail`     | Internal failure closes the call `FAILED`; the same transaction advances the versions.                                                                                 |
| `consent`  | Consent withdrawal/expiry moves the call to `ENDING`, invalidates acceptances, retains lobby cleanup, and inserts the chapter teardown.                                |
| `device`   | A bound trusted-device revocation schedules `chapterShutdown:enqueueDeviceLoss` in the revocation transaction; it blocks only open calls bound to that device.         |
| `recovery` | The minute cron repairs a missed transition on an open `HANDOFF_CONFIRMED` call whose current authority has failed, or on an `ENDING` call with a completed provision. |

The binding is derived only from the persisted `chapterProvisionIntents` → `chapterMedia` →
`recordingHandoffs` → `handoffClosureIntents` → call/chapter chain. No caller, operator, provider
body, room-name lookup, or current-authority value can invent it. Incomplete provisioning is
deliberately excluded and remains with the fenced provisioning discard/cleanup path.

`blockCallForChapterAuthorityLoss` closes a `HANDOFF_CONFIRMED` call as `CANCELLED`, clears the
retained lobby binding, and schedules the existing lobby teardown through
`schedulePreactiveLobbyShutdown` with a terminal `leave` binding. An `ENDING` or terminal call is
already blocked and is not patched again. A device-loss or recovery teardown leaves the chapter
`DRAFT`: shutting a room is not a legitimate chapter close.

## Request contract

Every request is a same-origin server-to-server `POST` with:

- `Authorization: Bearer <STORYTIME_CHAPTER_ROOM_SECRET>` (constant-time compared);
- `Content-Type: application/json`; at most 4096 body bytes;
- no browser `Origin` or `Sec-Fetch-Site` header;
- JSON exactly `{ "operation": "shutdown", "binding": { ... } }`.

The binding is the exact `VerifiedChapterRoomBinding` already persisted by Convex:

```json
{
  "operation": "shutdown",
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
  }
}
```

`roomSid` is mandatory. `authorityRevision` is the committed handoff revision persisted on the
provider binding, never the live call revision. A successful response is exactly:

```json
{
  "operation": "shutdown",
  "chapterRoomName": "st-chapter-test-<40 hex>",
  "roomSid": "<same provider room SID>",
  "roomAbsent": true
}
```

It is emitted only after a fresh provider read proves the exact canonical room name is absent. Any
other 200 shape, a changed SID, a redirect, malformed or oversized JSON, a timeout, or a non-200 is
not absence. Status meanings:

| Status | Body error                       | Meaning                                                                                                                     |
| ------ | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 400    | `invalid_json`/`invalid_request` | Malformed or non-canonical binding; no provider client was constructed.                                                     |
| 401    | `unauthorized`                   | Missing, malformed, or non-matching bearer credential.                                                                      |
| 403    | `origin_rejected`                | Browser-origin or browser-fetch metadata was present.                                                                       |
| 404    | `not_found`                      | `APP_ENV` is not `development` or `test`.                                                                                   |
| 409    | `room_conflict`                  | Changed SID, occupied/unknown participant, supervisor present, active recording, or active egress. The room is not deleted. |
| 413    | `payload_too_large`              | Declared or streamed body exceeded the bound.                                                                               |
| 415    | `unsupported_media_type`         | Content type was not `application/json` (optional UTF-8 charset allowed).                                                   |
| 503    | `chapter_shutdown_unavailable`   | Bad configuration, provider unavailable, timeout, or an unconfirmed result. Never treated as success.                       |

The route must never enable publication, change a participant grant, sign a token, start or stop
recording/egress, or delete a room by a name that is not the exact persisted SID.

## Durable state and recovery

`chapterShutdownIntents` is the durable owner:

- `authorityLoss` is immutable. It records the original `reason`, the blocked call version and
  authority revision, and optionally the acting adult/device, consent-loss ID, or revoked device.
  Operational retries never overwrite it.
- `recordingMayExist` is captured from the chapter/call state at loss. It is separate evidence;
  completion never writes a recording-stopped value.
- `status` is `PENDING` → `RUNNING` → `COMPLETED` or `DEAD_LETTER`.
- `attempt`, `notBefore`, `leaseExpiresAt`, and `heartbeatAt` bound every attempt. Backoff is 1s,
  2s, 4s, 8s; five attempts exhaust the window. An expired lease is retried once per cron pass.
- `roomAbsentConfirmedAt` is set **only** by a settlement carrying `roomAbsent: true` from the exact
  provider confirmation. A timeout, an expired lease, a dead letter, a 409, a wrong SID, or an
  absent operator inspection is not removal evidence.
- `recoveryCount` counts explicit operator-authorized recovery windows.

`chapterShutdown:recoverDue` runs every minute. It reschedules due `PENDING` intents, retries
abandoned `RUNNING` leases, and repairs missed blocking transitions:

1. open `HANDOFF_CONFIRMED` calls with a completed verified provision but no intent are checked
   against current consent, both active bound devices, draft chapter, profile/deletion and
   entitlement. Only a failed authority is blocked and enqueued (`reason: recovery`);
2. `ENDING` calls with a completed provision and no intent are enqueued without another call
   transition.

This bounded scan is a repair path, not a room lookup. A missing provision/media/handoff/closure
row resolves to no work and is left to the relevant provisioning or deletion path.

### Guarded recovery after terminal failure

Find the row by its opaque `intentId` and read `status`, `attempt`, `terminalReason`,
`authorityLoss`, `roomAbsentConfirmedAt`, and `recordingMayExist` before acting.

- `terminalReason: attempts_exhausted` means the bounded provider attempts failed. Confirm the exact
  room name/SID with authorized provider tooling.
- `terminalReason: provider_invalid` means the route rejected the binding (400/413/415). Re-derive
  the persisted binding; never hand-edit a room name or SID.
- `terminalReason: provider_conflict` means a 409 or a 200 naming a different SID. Inspect whether
  the exact room is occupied, recording, has active egress, or was replaced by a different SID.
  Never delete the replacement or the room by name.
- `terminalReason: binding_invalid` means the retained provision/media/handoff/closure chain no
  longer resolves. Do not rearm; investigate deletion/purge and provider state together.
- `authority_invalid` on a claim means the call still has current chapter authority or the chain is
  inconsistent. Do not force teardown of a still-authorized room.

After resolving the cause, invoke the internal mutation:

```text
chapterShutdown:retry { intentId: "<id>", expectedAttempt: <current attempt> }
```

It succeeds only for a `DEAD_LETTER` row with no `roomAbsentConfirmedAt`, the exact expected
attempt, and a still-resolving exact binding. It resets the bounded attempt counter, increments
`recoveryCount`, schedules immediately, retains the original `authorityLoss`, and writes
`chapter.room.shutdown_retry_requested`. It cannot synthesize absence. A successful re-run again
requires the exact 200 confirmation.

### Recording and lobby are separate

Do not interpret `roomAbsentConfirmedAt` as a recording stop. If `recordingMayExist` is true or the
shutdown route returns 409 because recording/egress is active, stop capture through the recording
authority/egress path, reconcile the recording state independently, and only then re-run shutdown.
The recording state machine is not advanced by this runbook.

Lobby removal is a separate `callShutdownIntents` row. A device-loss or recovery block schedules the
existing terminal `leave` lobby cleanup; chapter shutdown completion does not patch the call,
chapter, consent, recording acceptance, or lobby intent. A pending lobby teardown can dead-letter
without affecting an already-confirmed chapter-room absence, and vice versa.

## Environment names

Names only; set values through the uncommitted local environment or the approved deployment secret
store. Never print, commit, or paste a value.

| Name                            | Required | Notes                                                                                                                                 |
| ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                       | yes      | Must be `development` or `test`; any other value returns 404.                                                                         |
| `STORYTIME_WEB_ORIGIN`          | yes      | HTTPS origin only; no path, query, fragment, user, or password.                                                                       |
| `STORYTIME_CHAPTER_ROOM_SECRET` | yes      | Same server-only secret as chapter-room. 32-256 printable ASCII bytes, distinct from every other credential including lobby shutdown. |
| `LIVEKIT_URL` / keys            | yes      | Provider access used by the web adapter; never sent to a client.                                                                      |

Rotate the web and Convex copies together. A partial rotation surfaces as 401 and does not weaken
authentication; there is no cookie, session, or anonymous fallback. The route never runs in
production.

## Observability and verification

Convex writes `chapter.room.shutdown_queued` when the blocking transaction enqueues,
`chapter.room.shutdown_retry_requested` on guarded operator recovery, and
`chapter.room.shutdown_confirmed` only after exact absence. Audit metadata contains the reason,
versions, SID, and `recordingMayExist`; it contains no token, secret, transcript, or signed URL.
The pre-entry `chapterView` query returns `null` once access is blocked; chapter-room shutdown
completion does not make a view available again.

Focused evidence:

```bash
corepack pnpm --filter @storytime/web exec vitest run \
  tests/chapter-shutdown.test.ts \
  tests/call-authority-loss.test.ts \
  tests/call-shutdown.test.ts \
  tests/chapter-provision.test.ts
```

The tests use synthetic fixtures and no live provider call. A green unit run is not production
release evidence. A production release additionally requires real-provider evidence that an
occupied unrecorded room is closed only after exact SID confirmation, and that recording/egress
remains independently reconciled.
