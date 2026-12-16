# Chapter setup and first baton runbook (development/test sandbox)

This runbook covers the canonical five-choice family story setup for one recorded chapter. The
functions are development/test only: every entry point requires `APP_ENV=development` or `test`;
production returns `null`. Nothing here authorizes real family data, a live provider, a public
launch or AI processing. The legacy `choiceOps`, `baton` and `turnOps` scaffold is unchanged and is
not used by this boundary.

## Contract

Authenticated Convex functions:

- `chapterSetup:read({ callId, participantSid })`
- `chapterSetup:command({ callId, participantSid, expectedCallVersion,
expectedAuthorityRevision, expectedChapterVersion, requestId, command: "choose", optionId })`
- `chapterSetup:command({ callId, participantSid, expectedCallVersion,
expectedAuthorityRevision, expectedChapterVersion, requestId, command: "lock" })` (no
  `optionId`)

Both return `null` on any denial or exactly:

```
{
  callId, version, authorityRevision, chapterVersion,
  role: "remote" | "child",
  phase: "choosing" | "confirming" | "locked",
  actor: "remote" | "child",
  category: "character" | "setting" | "problem" | "tone" | "visualFormat" | null,
  options: Array<{ id, label }>,
  choices: Array<{ category, optionId, label, role }>,
  batonVersion: number
}
```

`version`/`authorityRevision` are the current call values. `chapterVersion` is the current chapter
version. `actor` is the role expected to act next: the alternating chooser while `choosing`, the
remote adult while `confirming`, and the remote baton holder after `locked`. `category` and
`options` are non-empty only in `choosing`. `batonVersion` is `0` before the lock and `1` after it.
The projection exposes no family, adult, device, room, participant identity, token or media value.

`participantSid` must be the caller's own current signed LiveKit connection for the role derived
from the verified session. The caller's role, both current connections and all authority are
server-derived; the client never selects them.

## Choice order, actors and catalogue

The five categories are fixed and each is chosen exactly once:

1. `character` — child
2. `setting` — remote
3. `problem` — child
4. `tone` — remote
5. `visualFormat` — child

The child always chooses first; the remote adult confirms the lock after the fifth choice. Options
come only from the server-approved, age-band-specific catalogue in
`convex/lib/chapterSetup.ts` (four vivid choices per category for each of `6-8`, `9-10` and
`11-12`). `optionId` is validated against exactly the expected category and the profile's stored
age band. Free text, client-supplied labels, turn capture and AI are not accepted or produced in
setup.

`requestId` must be an RFC 4122 version-4 UUID. A duplicated request ID replays only while the
exact command, actor, participant SID, option and expected versions still match and the original
result is still current; anything else is `null`.

## Live authority on every read and command

The same transaction re-derives all of the following; any missing, stale, revoked, ambiguous or
duplicate element returns `null`:

1. verified adult session and exactly one active trusted device;
2. the call is open, `schemaVersion: 1`, current sandbox environment and strictly `ACTIVE`
   (`RECONNECTING` and terminal states are denied);
3. `expectedCallVersion`/`expectedAuthorityRevision` match (commands) and the caller's chapter role
   is derived from the bound caller/nearby device pair;
4. exactly one exact recorded chapter room resolves: committed handoff, completed adult-lobby
   closure, `PREPARED` media, one completed `verify` provisioning intent, exact room name/SID and
   distinct participant identities;
5. current family membership/assignment, `child_session` consent bound to the call, active
   entitlement, both active devices, non-deleted profile and chapter in an allowed recorded state;
6. exactly one `chapterRecordings` row in phase `recording` whose activation is confirmed for the
   current participant SIDs, both current recording acceptances and the current notice version
   (`checkRecordingAuthority`);
7. exactly four provider-confirmed active segments (camera+microphone for each role) through
   `segmentSummary`; fewer streams deny setup rather than showing a false success;
8. exactly one current signed connection per role, the caller's SID is its own role connection,
   and both match the recording's current SIDs. Stale, replaced, departed or ambiguous connections
   fail closed.

`hasCurrentChapterAuthority` covers consent, entitlement, membership/assignment, devices, chapter
state and pending profile deletion. The recording check additionally covers capture consent, both
acceptances and provider permissions for the new tracks. Setup never repairs, creates or advances
on denial.

## Lock and first baton

The lock is accepted only for the remote adult when the persisted state is `confirming`, exactly
five ordered choices exist, the chapter is still `SETUP_IN_PROGRESS`, and every live authority
check above still holds. In one mutation it:

1. patches the chapter `SETUP_IN_PROGRESS -> SEED_LOCKED` (version + 1);
2. patches the chapter `SEED_LOCKED -> STORY_ACTIVE` (version + 2);
3. inserts exactly one `chapterBatons` row: `version: 1`, `status: "OPEN"`, holder role `remote`,
   holder participant identity = the persisted remote chapter participant;
4. sets the immutable seed on `chapterSetupStates` and marks the row `locked`;
5. appends ordered events `seed_lock` (sequence 6) and `baton_open` (sequence 7);
6. writes the idempotency receipt and a content-free audit row.

The call version and authority revision do not change, and recording state/media/permissions are
not touched. After the lock, `choose` and fresh `lock` requests are denied; only the exact duplicate
lock receipt still replays. Session stop/help remain available through `chapterRecording:command`
and are not gated by setup.

## Persistence for replay

The schema owner spreads `chapterSetupTables` from `convex/lib/chapterSetupTables.ts`. Tables:

- `chapterSetupStates` — one row per chapter: exact room/recording binding, ordered choices,
  phase/actor/category, immutable seed, baton version and lock evidence.
- `chapterSetupEvents` — server-sequenced append-only ledger: `seed_choice` 1..5, then `seed_lock`,
  then `baton_open`, with actor, category, option, label, call/authority/chapter versions and
  server timestamps.
- `chapterSetupReceipts` — one row per call/trusted-device/request ID for duplicate-command
  replay; no room, identity or label is retained.
- `chapterBatons` — the versioned singleton allocation; this slice creates only the first `OPEN`
  version 1 held by the remote identity.

## Reconnect and authority loss

A signed connection loss moves the call to `RECONNECTING` under the separate chapter-access/rejoin
slice. Setup reads and commands return `null` until the exact rejoin succeeds and recording
permissions are re-confirmed for the new SIDs and all four streams are active again. Setup never
extends grace, downgrades authority or reuses a departed SID. Consent withdrawal, device
revocation, entitlement loss, pending deletion, recording degradation or stream loss all make setup
unavailable immediately.

## Verification

```
corepack pnpm typecheck:convex
corepack pnpm --filter @storytime/web typecheck --incremental false
corepack pnpm --filter @storytime/web exec vitest run tests/chapter-setup.test.ts tests/chapter-recording.test.ts
```

The deterministic synthetic tests use a frozen clock and the canonical call/consent/recording
handlers. They cover the exact initial projection (without creating state), the five-choice
child-first alternation and attribution, duplicate request replay, out-of-turn/out-of-order/unknown
options, stale call/authority/chapter versions, concurrent duplicate choices and locks, stale and
departed SIDs, unrenewed replacement connections, consent/entitlement/device/deletion/call/chapter/
recording revocation, insufficient active streams, atomic lock to `STORY_ACTIVE`, immutable seed,
first OPEN baton, ordered replay events, and that recording status plus stop/help stay reachable.

## Known gaps in this slice

- Baton capture/submit/cancel and later baton passing are a later story-runtime slice; this slice
  allocates and persists only the first `OPEN` version 1.
- Setup does not reserve or consume adventure credits; it revalidates the existing call authority,
  including the exact chapter-owned credit hold, through the shared credit/authority reader. Any
  chapter-credit lifecycle change must keep that hold current for the recorded call.
- No setup option is sent to STT/LLM/image providers, and no turn is created.
- These functions are development/test only. No deployment, live provider, real child data,
  replay composition or release evidence is claimed here.
