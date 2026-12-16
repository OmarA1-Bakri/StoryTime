# Chapter recording runbook (development/test sandbox)

This runbook covers the authorized start, stop and help boundary for one recorded family
chapter. Production is intentionally not supported by these functions: every entry point
requires `APP_ENV=development` or `test`, and the internal provider routes return 404 outside
the sandbox. Nothing here authorizes a real family, a live provider or a public launch.

## Contract

Authenticated queries/mutations:

- `chapterRecording:read({ callId, participantSid })`
- `chapterRecording:command({ callId, participantSid, expectedCallVersion,
expectedAuthorityRevision, expectedBoundaryVersion, requestId,
command: "start" | "stop" | "help" })`

Both return `null` on denial/unavailability, or exactly:

```
{
  callId, version, authorityRevision, boundaryVersion,
  role: "remote" | "child",
  phase: "off" | "starting" | "recording" | "degraded" | "recovering" | "stopping" | "stopped",
  canPublish, canStart, canStop, activeStreams
}
```

`version`/`authorityRevision` are the current call values. `participantSid` must be the signed
current connection for the server-derived role (a persisted start SID is accepted only for a
stopping/stopped projection after the call has left `ACTIVE`). The call's join-only chapter JWT is
unchanged: recording never upgrades a token, and media permissions are changed out of band by the
isolated provider route.

## Start preconditions

A start is accepted only when all of these still hold in the same mutation:

1. The caller is the remote adult (`callerDeviceId`/`callerAdultId`), the call is open
   `HANDOFF_CONFIRMED`, and the chapter is `DRAFT`.
2. `expectedCallVersion`/`expectedAuthorityRevision`/`expectedBoundaryVersion` match.
3. The completed, verified chapter room chain resolves: prepared media, committed handoff,
   completed closure, exactly one COMPLETED `verify` provisioning intent, exact room SID/name and
   distinct participant identities.
4. The current recording notice version, current consent (`child_session` + `chapter_capture`),
   entitlement, both active adults/devices, non-deleted profile and both ACCEPTED recording
   acceptances are current.
5. Exactly one signed current connection exists for each role, both match the latest boundary
   round's connections, and the round is `ACKNOWLEDGED` with both acknowledgement timestamps and
   an unexpired TTL.
6. The remote `participantSid` equals that current connection.

On success, in one transaction: the call moves to `ACTIVE` (version + 1), the chapter moves to
`RECORDING_STARTING` (version + 1), and one `chapterRecordings` row is created with phase
`starting`, the acknowledged `boundaryVersion`, the exact `VerifiedChapterRoomBinding` and both
start SIDs. Provider permission activation is scheduled as a separate leased intent.

## Activation, four streams and setup

`chapterRecording:activate` claims the persisted activation intent, calls
`POST /api/internal/chapter-media` with `{ operation: "activate", input: { binding,
remoteParticipantSid, childParticipantSid } }` and settles only the matching attempt:

- A 200 is accepted only when it names the exact persisted room name/SID and both roles, each with
  the exact participant SID, `canPublish`, `canSubscribe` and exactly camera+microphone sources.
  Anything else is uncertain/conflicting.
- Timeout, redirect, malformed body or 5xx is `unavailable`. The exact activation is retried
  idempotently under a lease (max 4 attempts, bounded backoff).
- Exhaustion or an invalid/conflict result marks activation `failed`, the recording `degraded`
  (visible, never a silent success), and schedules provider permission revocation as compensation.

The chapter may leave `RECORDING_STARTING` for `SETUP_IN_PROGRESS` only when the segment owner
reports exactly four provider-confirmed `active` streams. Fewer streams keep the recording
`starting`/`degraded` and the chapter in `RECORDING_STARTING`. Recording is never inferred from an
acknowledgement, a permission grant, a room being present or an egress request.

## Reconnect, degradation and grace

Presence changes schedule `chapterRecording:refresh`. A currently joined connection is evidence
from the call version at which it was observed, with the current authority revision; the latest
event per connection decides presence. A transient old+new `joined` pair is ambiguous: it blocks
new tracks and shows `degraded`, but it is not treated as an immediate stop. Once the signed
departure of the old connection arrives, the recording adopts the new SIDs, resets activation to
pending and re-authorizes before new tracks. Clients must republish camera/microphone after a
rejoin (new track SIDs); the segment owner defers queued publication events while activation is
pending/running and never reuses a stopped segment's file prefix. If the ambiguity or a missing
connection persists, the grace mutation stops the recording instead of leaving it stalled.

On a reconnect:

- permissions are re-activated for the new SIDs before new tracks are allowed;
- the recording becomes `degraded` and existing open segments are stopped as new tracks publish;
- when all four streams are active again the recording returns to `recording` under the same
  chapter.

A missing participant degrades a recording that was `recording`. When a signed departure leaves one
required role with no live connection, the call enters a **fixed** reconnect window:

- call -> `RECONNECTING` (version + 1, authority revision unchanged) with a persisted
  `{startedAt, deadlineAt, role, lostParticipantSid, lostConnectionId}`; `deadlineAt` is exactly
  `startedAt + 60_000` and later events never move or extend it;
- the recording remains observable/degraded and the remaining adult keeps recording status,
  stop and help;
- only the exact bound device of the lost role may call `chapterAccess:authorize` for the same call.
  The pre-read re-derives the persisted room, requires the returning identity to be absent, takes the
  peer SID from signed current presence (or `null`), and takes the persisted single-track egress IDs
  whose tracks belong to the recording's current participant SIDs (ended tracks included, historical
  reconnects excluded, maximum four);
- before and after the read-only `POST /api/internal/chapter-rejoin` with
  `{operation:"rejoin", binding, role, peerSid, egressIds}` and the chapter-room service bearer, the
  full Convex authorization is re-run. Only an exact 200 naming the persisted room name/SID is
  accepted; 409 is a conflict, 400/413/415 are invalid, and any other status, redirect, timeout,
  malformed or oversized body is uncertain and fails closed;
- the call returns to `ACTIVE` (version + 1) only after both roles have current signed connections
  and the replacement connection SIDs have confirmed renewed publish permissions. Four
  provider-confirmed active streams still gate `SETUP_IN_PROGRESS`; the route never grants a token,
  permission or `ACTIVE` state by itself;
- at `deadlineAt` the `chapterRecording:expire` mutation stops through the canonical recovery path
  with `authorityLoss.reason = "recovery"`. A persisted deadline is never extended, and the
  bounded `chapterRecording:recoverDue` cron enforces a lost scheduled expiry.

An old scheduled expiry cannot stop a call that is still inside its fixed window; a call that is
already `ACTIVE` is unaffected. The original pre-entry `verify` path is unchanged for
`HANDOFF_CONFIRMED`, and an `ACTIVE` call may re-read the same exact room through it.

Interrupted provider work is recovered by the `chapterRecording:recoverDue` cron: an expired
activation/revocation lease is re-armed as a pending intent and rescheduled; an intent that already
used all attempts is terminally marked failed, degraded visibly and compensated. Recovery never
confirms a provider effect.

## Stop, help, authority loss

Either current adult may call `stop`; `help` takes the same safety path. Stop requires the current
call versions and the recording's `boundaryVersion`. It runs once and is idempotent by request ID:

- recording -> `stopping`, activation pending intents terminated, revocation pending;
- call -> `ENDING` (version + 1, authority revision + 1);
- chapter -> `FINALIZING`;
- every open segment is marked to stop (provider stop is performed by the segment action);
- a chapter-room shutdown intent is enqueued with `authorityLoss.reason = "stop"`;
- provider permissions are revoked only after an in-flight activation can no longer grant them.

Consent/device loss uses the existing call-authority-loss path, which already blocks the call,
finalizes the chapter and enqueues exact room teardown; `refresh` then stops segments and revokes
permissions. Bound-device revocation during a fully active recording is additionally compensated
**immediately** by `chapterShutdown:enqueueDeviceLoss` in the revocation transaction: the canonical
stop transition runs in that mutation (call `ENDING`, chapter `FINALIZING`, recording `stopping`,
open segments marked to stop, revocation pending, chapter-room shutdown with
`authorityLoss.reason = "device"`). It does not wait for a provider webhook or the connection grace
period. A missed recovery or a departed connection after the fixed deadline uses the same stop path
with `authorityLoss.reason = "recovery"`.

An uncertain provider result is never treated as confirmed. Revocation retries under a lease and
never claims that media is gone; room absence remains independent chapter-shutdown evidence.

## Internal functions and jobs

- `chapterRecording:refresh` — presence/segment reconciliation (internal mutation; scheduled).
- `chapterRecording:expire` — connection grace expiry (internal mutation; scheduled).
- `chapterRecording:recoverDue` — cron recovery for interrupted permission leases (internal
  mutation, batch-bounded, empty args).
- `chapterRecording:activate` / `chapterRecording:revoke` — leased provider actions.
- `chapterSegments:recoverDue` — cron recovery for pending segment egress
  (`convex/lib/chapterSegments.ts`).

## Configuration (sandbox only)

| Variable                                               | Required   | Notes                                                                                  |
| ------------------------------------------------------ | ---------- | -------------------------------------------------------------------------------------- |
| `APP_ENV`                                              | yes        | `development` or `test`; anything else disables the boundary.                          |
| `STORYTIME_WEB_ORIGIN`                                 | yes        | HTTPS origin (HTTP only for loopback) with no path, query, fragment, user or password. |
| `STORYTIME_CHAPTER_MEDIA_SECRET`                       | yes        | Server-only 32-256 printable ASCII bytes; distinct from every other credential.        |
| `STORYTIME_CHAPTER_ROOM_SECRET`                        | for rejoin | Same service secret as the rejoin/room routes; distinct from lobby/media credentials.  |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | yes        | Sandbox LiveKit used by the isolated chapter-media route.                              |
| `LOCAL_S3_*`                                           | for egress | Private local MinIO configuration for per-track objects.                               |

Never log or commit any of these values. No raw media, tokens, participant identities or room names
belong in client logs, analytics or tickets.

## Verification

```
corepack pnpm typecheck:convex
corepack pnpm --filter @storytime/web typecheck --incremental false
corepack pnpm --filter @storytime/web exec vitest run tests/chapter-rejoin.test.ts tests/chapter-recording.test.ts tests/chapter-shutdown.test.ts tests/chapter-access.test.ts
corepack pnpm --filter @storytime/web exec vitest run tests/chapter-segments.test.ts tests/chapter-boundary.test.ts tests/chapter-presence.test.ts tests/chapter-view.test.ts
```

The deterministic tests use controlled clocks and synthetic provider doubles. They cover the
happy path, duplicate replay, stale versions, child/unauthorized start denial, no setup before four
confirmed streams, visible activation degradation, stop-once with reason `stop`, revocation after
an in-flight activation, an already-blocked call, provider response validation,
departure -> degraded -> grace stop, the fixed one-window reconnect, exact-device rejoin failure
cases, post-read authority loss, permission-gated restoration, deadline expiry and immediate
device-loss compensation. Credit tests prove the final credit is held once in the start mutation,
never spent at start and cannot admit a second call.

## Known gaps in this slice

- The credit hold is created atomically at start, but `CONSUME`/`RELEASE` settlement for
  `STOPPED`/cancelled chapters belongs to the chapter-credit owner and is not wired here. A retained
  reservation deliberately blocks new admission until that owner settles it.
- The `POST /api/internal/chapter-rejoin` route and its LiveKit adapter are the chapter-rejoin
  boundary owner's slice; this slice calls and validates it, and its own route suite proves the
  provider-level occupancy/egress checks.
- These functions are development/test only. No deploy, live provider, real child data, replay
  composition or release evidence is claimed here.
