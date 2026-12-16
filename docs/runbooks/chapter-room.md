# Chapter room service boundary runbook

`POST /api/internal/chapter-room` is a development/test-only, service-only boundary between the
Convex chapter orchestration and the LiveKit room adapter. It is not a client API. It creates,
verifies, or discards exactly one server-derived chapter room after the unrecorded adult lobby has
been closed and the handoff binding has been persisted. It never signs a token, grants a
participant role, starts egress, captures media, or grants chapter/recording authority.

The adapter contract is defined by
[`apps/web/app/api/livekit/chapter/provider.ts`](../../apps/web/app/api/livekit/chapter/provider.ts);
the handler is [`apps/web/app/api/internal/chapter-room/route.ts`](../../apps/web/app/api/internal/chapter-room/route.ts).

## Environment names

Names only; set values through the uncommitted local environment or the approved deployment secret
store. Never print, commit, or paste a value.

| Name                            | Required | Notes                                                                                                                                    |
| ------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ENV`                       | yes      | Must be `development` or `test`. Any other value returns 404; the route never operates in production.                                    |
| `STORYTIME_CHAPTER_ROOM_SECRET` | yes      | Server-only service secret shared only by web and the Convex action. 32-256 printable ASCII bytes, distinct from every other credential. |
| `LIVEKIT_URL`                   | yes      | `wss://` (or local `ws://localhost` / `ws://127.0.0.1` only); no path, query, fragment, user, or password.                               |
| `LIVEKIT_API_KEY`               | yes      | Provider credential; never sent to a client.                                                                                             |
| `LIVEKIT_API_SECRET`            | yes      | Provider credential; never sent to a client.                                                                                             |

The service secret must not equal `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `CLERK_SECRET_KEY`,
`CLERK_SYNC_SECRET`, `CLERK_WEBHOOK_SIGNING_SECRET`, `STORYTIME_LOBBY_SHUTDOWN_SECRET`,
`STORYTIME_REAUTH_SECRET`, `VPC_WEBHOOK_SECRET`, `VPC_PROVIDER_API_KEY`,
`REVENUECAT_WEBHOOK_SECRET`, `STRIPE_SECRET_KEY`, or `STRIPE_WEBHOOK_SECRET`; the route fails
closed with 503 rather than reuse a credential across boundaries.

Rotate the web and Convex copies together. A partial rotation surfaces as 401 and does not weaken
authentication; there is no cookie, session, or anonymous fallback.

## Request contract

Every request is a server-to-server `POST` with:

- `Authorization: Bearer <STORYTIME_CHAPTER_ROOM_SECRET>` (constant-time compared);
- `Content-Type: application/json`; at most 4096 body bytes;
- no browser `Origin` or `Sec-Fetch-Site` header.

```json
{
  "operation": "prepare",
  "binding": {
    "environment": "test",
    "callId": "<opaque id>",
    "chapterId": "<opaque id>",
    "authorityRevision": 1,
    "chapterRoomName": "st-chapter-test-<40 hex>",
    "remoteParticipantId": "chapter-remote-<40 hex>",
    "childParticipantId": "chapter-child-<40 hex>",
    "supervisorParticipantId": "nearby-<opaque>"
  }
}
```

`verify` and `discard` use the same binding plus `"roomSid": "<provider room SID>"`. `roomSid` must
be absent for `prepare` and present for `verify` and `discard`. The route rejects any extra field, a
room name or environment that does not match the configured sandbox, reused participant identities,
and any binding that the adapter would reject. Persisted bindings are derived by Convex; this route
does not accept caller-derived rooms, identities, tokens, or grants.

A 200 response is exactly:

```json
{ "operation": "prepare", "chapterRoomName": "st-chapter-test-<40 hex>", "roomSid": "<sid>" }
```

It is emitted only after the adapter has confirmed the exact provider SID. `prepare` additionally
requires a provider-confirmed empty room (preparation happens before any chapter token is issued).
`discard` requires provider-confirmed absence: a removed room, a room that was already absent, or a
retried discard that now observes absence. Every other outcome is a non-2xx failure with a generic
body and `cache-control: no-store`; the route never redirects.

| Status | Body error                 | Meaning                                                                                                      |
| ------ | -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 400    | `invalid_json`             | Body was not valid bounded UTF-8 JSON.                                                                       |
| 400    | `invalid_request`          | Schema or cross-field binding failure; no provider client was constructed.                                   |
| 401    | `unauthorized`             | Missing, malformed, or non-matching bearer credential.                                                       |
| 403    | `origin_rejected`          | Browser-origin or browser-fetch metadata was present.                                                        |
| 404    | `not_found`                | `APP_ENV` is not `development` or `test`.                                                                    |
| 409    | `room_conflict`            | Changed SID, occupied or recording room, active egress, duplicate rooms, or a non-empty room during prepare. |
| 413    | `payload_too_large`        | Declared or streamed body exceeded the bound.                                                                |
| 415    | `unsupported_media_type`   | Content type was not `application/json` (optional UTF-8 charset allowed).                                    |
| 503    | `chapter_room_unavailable` | Bad configuration, provider unavailable, timeout, or an unconfirmed result. Never treated as success.        |

## Recovery

1. **404** — correct `APP_ENV` for the environment being exercised. Do not enable the route in
   production to work around the response.
2. **401** — reconcile the exact secret in the web and Convex environments; confirm the caller sends
   one `Bearer` token with no extra whitespace. Do not add a session/cookie fallback.
3. **403** — call from the Convex server action. Do not disable the origin/fetch-metadata rejection.
4. **400** — re-derive the binding from Convex. Confirm the room-name environment matches
   `APP_ENV`, `roomSid` presence matches the operation, and identities are the persisted chapter
   remote/child plus the departed-lobby supervisor. Never hand-edit or synthesize a room name.
5. **409** — the provider disagrees with persisted evidence. Do not delete, recreate, or overwrite
   the room from an operator shell. Inspect the exact canonical room name with authorized LiveKit
   tooling, confirm whether the SID changed, the room is occupied/recording, or automatic egress is
   active. Reconcile through the Convex state transition and audit path; a missing bound room is a
   conflict, not a reason to create a replacement.
6. **503** — confirm all five environment names above are present and valid, then check provider
   reachability. Re-run the same operation with the same binding: `prepare` is idempotent and
   reuses the exact room, `verify` is read-only, and `discard` re-reads before deleting. If a delete
   response was lost, retrying `discard` confirms absence without another delete. Never report
   success from an uncertain result. A timeout is unknown state, not a failure that permits a
   blind retry against a different room.
7. Treat repeated provider failures as an incident: the chapter must not advance past `DRAFT`
   until `prepare`/`verify` return confirmed success and the lobby closure is persisted.

### Exhausted discard

Read the original authority decision in `fenceReason` and provisioning exhaustion in
`terminalReason`. The provisioning intent stays `DEAD_LETTER` with its original attempt count.
An exhausted discard with an exact binding queues up to three separate cleanup attempts. They
wait 60 seconds after exhaustion, then 120 and 240 seconds after retryable failures or expired
leases. The chapter provisioning recovery cron reschedules due cleanup and expired leases from
the same index. These attempts can only discard the retained binding.

`cleanup.status: FAILED` requires investigation. A binding conflict, unsafe binding, or invalid
request stops the automatic attempts. Check the exact persisted binding and provider state using
the recovery steps above. After resolving the cause, invoke the internal
`chapterProvision:retryRoomCleanup` mutation with the opaque `intentId` and the current
`cleanup.attempt` as `expectedAttempt`. A successful request schedules one guarded attempt
after 60 seconds. It cannot be requeued with the same version once claimed. Older exhausted
discard rows with no cleanup record can be requeued with `expectedAttempt: 0`. Their historical
`attempts_exhausted` fence is retained because the overwritten authority reason cannot be
reconstructed from that row.

Use `reconciledAt` as evidence of confirmed absence. An expired lease, terminal status, absent
response, or a changed SID supplies no removal evidence. Never delete a room by name from an
operator shell.

## Boundaries and verification

This route performs no token signing, grant issuance, egress start, recording, capture, or
production call. It does not log request bodies, secrets, provider errors, or participant/room
values. Observability lives in the Convex command/audit path (opaque IDs and outcomes only).

Focused evidence:

```bash
corepack pnpm --filter @storytime/web exec vitest run \
  tests/chapter-room-route.test.ts \
  tests/chapter-room-provider.test.ts \
  tests/livekit-middleware.test.ts
```

The suite uses synthetic LiveKit SDK doubles and requires no live provider call. A green unit run is
not production release evidence.
