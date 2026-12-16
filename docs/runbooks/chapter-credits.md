# Chapter credit reservation and settlement runbook

Chapter credits follow the canonical ledger in [state-machines §12](../state-machines.md#12-entitlement-credit):
a credit is `RESERVED` when a chapter crosses the recording/start threshold, `CONSUMED` when a
valid retained chapter reaches `STOPPED`, `RELEASED` when the chapter is cancelled before meaningful
retained work, and `REFUNDED` only through an explicit idempotent policy operation. A mutable
decrement alone cannot enforce that, because the previous call checks only required
`entitlements.remainingAdventureCredits >= 1`; two concurrent starts could both pass before either
charged the same final allowance.

The implementation is server-only:

- [`convex/lib/chapterCredits.ts`](../../convex/lib/chapterCredits.ts) — table definitions, atomic
  helpers and reconciliation;
- [`convex/chapterCredits.ts`](../../convex/chapterCredits.ts) — internal repair and policy
  mutations plus the reconciliation query;
- the recording start transition in
  [`convex/lib/chapterRecording.ts`](../../convex/lib/chapterRecording.ts) calls
  `reserveChapterCredit` in the same mutation immediately before the accepted start writes;
- [chapter finalization](chapter-finalization.md) closes the call on exact teardown and commits
  retained or cancelled chapter settlement;
- [`apps/web/tests/chapter-credits.test.ts`](../../apps/web/tests/chapter-credits.test.ts) —
  deterministic synthetic coverage.

`chapterCreditTables` is spread into [`convex/schema.ts`](../../convex/schema.ts). No client query
or public HTTP route exposes the ledger.

## Balance model

`entitlements.remainingAdventureCredits` remains the granted, not-yet-consumed pool owned by the
existing plan/entitlement surface. The ledger only moves between these states:

```text
available = entitlements.remainingAdventureCredits - open RESERVE holds
consume   : open hold -> CONSUME, decrement remainingAdventureCredits by exactly 1
release   : open hold -> RELEASE, entitlement pool unchanged
refund    : CONSUME -> REFUND, increment remainingAdventureCredits by exactly 1 (once)
```

One owner-wide `chapterCreditAccounts` row keeps the hold measurement O(1) and atomic inside the
same Convex mutation; it is derived state, never authoritative. The append-only
`chapterCreditLedger` is authoritative evidence. `reconcileOwnerChapterCredits` rebuilds the
counters from the ledger and fails closed on drift.

No grants, renewals, expiry, payments, checkout, or production capability are created here. Those
remain owned by the plan/entitlement source. A refund restores exactly one previously consumed
credit; it is not a new grant.

## Table contracts

### `chapterCreditAccounts`

| Field                     | Meaning                                            |
| ------------------------- | -------------------------------------------------- |
| `ownerUserId`             | Family billing owner; unique per row (`by_owner`). |
| `reserved`                | Open `RESERVE` entries.                            |
| `consumed`                | `CONSUME` entries net of `REFUND`.                 |
| `released` / `refunded`   | Historical totals.                                 |
| `lastLedgerId`, `version` | Last movement and optimistic version.              |
| `updatedAt`               | Last movement time.                                |

### `chapterCreditLedger`

Append-only. One `RESERVE` per chapter; at most one of `CONSUME`/`RELEASE`; at most one `REFUND`
per `CONSUME`.

| Field                                  | Meaning                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `environment`                          | `development` or `test`; must equal the call and `APP_ENV`.                                                                         |
| `ownerUserId`, `familyId`, `profileId` | Server-derived scope; never taken from a caller.                                                                                    |
| `chapterId`, `callId`                  | Exact chapter and call the movement settles.                                                                                        |
| `kind`                                 | `RESERVE`, `CONSUME`, `RELEASE`, `REFUND`.                                                                                          |
| `quantity`                             | Always `1`.                                                                                                                         |
| `operationKey`                         | `reserve:<chapterId>`, `consume:<chapterId>`, `release:<chapterId>`, `refund:<chapterId>:<policyOperationId>` (`by_operation_key`). |
| `reservationId`                        | The open `RESERVE` a settlement closes.                                                                                             |
| `consumptionId`                        | The `CONSUME` a refund reverses.                                                                                                    |
| `policyOperationId`                    | Explicit refund operation key.                                                                                                      |
| `evidence`                             | Content-free versions, counters and retained-segment count at settlement.                                                           |
| `createdAt`                            | Controlled-clock timestamp for `by_owner_created` reconciliation pagination.                                                        |

Indexes: `by_chapter`, `by_operation_key`, `by_owner_created`. No child name, story text, room,
participant identity, token, transcript, or media URL is stored.

### `chapterCreditPolicyOperations`

One row per explicit refund policy operation: `policyOperationId` (unique `by_policy_operation`),
`ownerUserId`, family/profile/chapter/call, `reason` (`provider_failure`, `policy_exception`,
`dispute`, `operator_correction`), `ledgerId`, `createdAt`.

## Reserve

`reserveChapterCredit(ctx, call, now)` returns `true` only when all of the following hold, and it
is called inside the same mutation as the recording-start write:

1. `APP_ENV` and the call environment are `development`/`test` and equal.
2. The passed call snapshot still equals the persisted row (family, profile, chapter, environment,
   status, open, version, authority revision). A stale snapshot is denied.
3. The call is open and is the exact single open call for its family and profile
   (`callSessions.by_family_profile_open`). A competing or cancelled call cannot hold a credit.
4. The chapter belongs to the call's family and profile.
5. Family and profile are active, their owners agree, and no profile deletion request is
   `requested`/`processing`.
6. Exactly one active entitlement row exists for the family owner, with a safe non-negative
   `remainingAdventureCredits`.
7. No derived-account drift: ledger entries without the account row deny the start.
8. The chapter has no ledger entry and is at the threshold: `HANDOFF_CONFIRMED` + `DRAFT`, or
   `ACTIVE`/`RECONNECTING` + `RECORDING_STARTING` (the two orderings of the same mutation).
9. `remainingAdventureCredits - reserved >= 1`; the hold is created only after the final re-read
   confirms the same call/chapter state, so the final reserved credit still leaves this call
   authorized.

A duplicate start for an existing open hold returns `true` with no second hold while the recorded
call remains authorized. A settled (consumed/released) or refunded chapter is denied. Every denial
returns `false` without writing.

`chapterCreditAvailable(ctx, ownerUserId)` returns the net balance for admission paths, or `null`
for a missing/inactive plan or derived drift. Admission checks in calls/call inbox should use it
instead of the raw `remainingAdventureCredits >= 1` comparison so a family is not offered a call it
cannot start.

Call continuation uses `hasOpenChapterCreditReservation(ctx, call)` instead of a second query: it
returns `true` only for the exact current call's open, unsettled hold with a consistent account
(`reserved >= 1`). Authority re-checks (`convex/lib/calls.ts`) must accept that call when the
granted remainder reads zero because this same call holds the final credit, and must still require
the active plan, current consent, both active bound devices, and the normal call/chapter state.

## Consume

`consumeChapterCredit(ctx, call, now)` requires, from persisted state:

- the call is closed as `ENDED` and the chapter is `STOPPED`. The family and profile are active
  and their ownership agrees, with no applicable deletion request;
- the exact open `RESERVE` for this chapter/call/owner exists and no `RELEASE`/`REFUND` exists;
- the exact stopped recording matches the immutable ledger and verified input boundary, and the
  unique pending `COMPOSE_REPLAY` outbox row references that boundary;
- the plan still has at least one remaining credit and the account has at least one open hold.

It inserts one `CONSUME`, closes the hold (`reserved - 1`), records `consumed + 1`, and decrements
`entitlements.remainingAdventureCredits` by exactly one in the same mutation. A replay returns
`true` without another movement. A chapter that is `FINALIZING`, `RECOVERING`, `CANCELLED`,
`COMPOSING`, `READY`, or missing the stopped recording is denied; nothing is "prematurely settled".

## Release

`releaseChapterCredit(ctx, call, now)` requires:

- the call is closed (`open: false`) in a terminal status (`ENDED`, `DECLINED`, `MISSED`,
  `CANCELLED`, `EXPIRED`, `FAILED`);
- the chapter is `CANCELLED` or `FAILED_TERMINAL`;
- the exact open `RESERVE` exists and no `CONSUME` or `REFUND` exists;
- **proven no meaningful retained work** from a terminal pre-active exit with no recording or
  story work, or a stopped recording with exact completed teardown and affirmative proof that no
  segment was dispatched and no story work exists. Ambiguous or truncated evidence keeps the hold.

It inserts one `RELEASE`, closes the hold (`reserved - 1`), records `released + 1`, and leaves the
entitlement pool untouched. A replay returns `true` without a second movement. A `STOPPED` chapter
is never released; it is consumed.

## Refund

`refundChapterCredit(ctx, { callId, policyOperationId, reason }, now)` is the only path that can
return a consumed credit to the pool, and only through the internal
`chapterCredits:refundPolicyOperation` mutation. The caller owns authorization of the policy
operation; the ledger enforces:

- one `CONSUME` for the chapter, no existing `REFUND`;
- the consumption belongs to the exact call/chapter/family/profile/owner;
- a well-formed, unique `policyOperationId` (8–128 URL-safe characters) and a known `reason`;
- a repeat of the same operation ID with the same call/chapter/reason is a no-op success; a reused
  ID with a different scope is refused;
- a second, distinct operation for the same consumption is refused.

It inserts one `REFUND` plus the policy-operation row, records `consumed - 1` and `refunded + 1`,
and increments `remainingAdventureCredits` by exactly one.

## Atomicity, concurrency and rollback

Every helper is a plain mutation transaction body: it reads all proofs, then writes the ledger,
the derived account, the entitlement (consume/refund), and the audit row. Convex's serializable
mutations plus the single owner account row mean competing starts cannot both take the final hold;
the losing transaction either reads the winner's hold or retries with a fresh read. If the
surrounding mutation throws for any reason — including an audit write failure — all ledger, account,
policy, entitlement and audit writes roll back together. Duplicate commands cannot double-charge.

## Reconciliation and operations

Read-only reconciliation is available as `chapterCredits:reconcileOwner` with
`{ ownerUserId }`. It reads the owner's ledger through `by_owner_created`, with a 2,000-entry
limit and one extra row to detect overflow. When the ledger fits in that window, reconciliation
checks the exact chapter and call by ID for each open reservation. Settled reservations rely on
their ledger entries, including after deletion.

| Issue                  | Action                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `entitlement_missing`  | Restore/inspect the plan through the plan owner. Do not create credits here.                                                  |
| `account_missing`      | Ledger exists without its derived account. Freeze new starts for the owner and investigate; do not delete rows.               |
| `account_drift`        | More than one account row. Freeze starts, identify the canonical row, repair via a reviewed migration.                        |
| `counter_mismatch`     | Derived counters disagree with the ledger. Freeze starts, re-derive from the ledger, repair explicitly.                       |
| `invalid_chain`        | Duplicate/invalid operation key or broken reservation link. Do not hand-edit; preserve evidence.                              |
| `negative_available`   | Holds exceed the remaining pool. Freeze starts; investigate a missed consume/release or external plan edit.                   |
| `orphaned_reservation` | An open hold has lost its settlement lifecycle. Escalate to the entitlement policy owner using the reservation ID and reason. |
| `scan_limit`           | Owner exceeds the bounded reconciliation window. Reconcile in an approved batch job.                                          |

Each `orphanedReservations` finding has only an opaque `reservationId` and a reason.
`chapter_quarantined` means the chapter has entered `DELETING`, which blocks settlement.
`chapter_deleted` means a `DELETED` chapter tombstone remains after purge. `chapter_missing`,
`call_missing` and `scope_mismatch` indicate absent or mismatched links. An empty list alongside
`scan_limit` means the lifecycle check did not run. Reconciliation leaves the reservation and
balance in place and writes no new evidence. Keep erasure running independently.

[PRD `ST-OP-004`](../../PRD.md#88-notifications-settings-entitlements-and-support) ties idempotent
credit debit and restoration to the chapter lifecycle. [State machines §12](../state-machines.md#12-entitlement-credit)
requires valid retained `STOPPED` evidence for consumption, cancellation before meaningful
retained work for release, and an explicit policy operation for refunds. [State machines §11](../state-machines.md#11-deletion-job)
and [security and privacy §15](../security-privacy.md#15-deletion-and-export) give quarantine
and purge precedence. Missing media after erasure supplies no proof that the chapter was cancelled
before meaningful work. The canonical rules do not specify a settlement for this unresolved hold.

Guarded repair entrypoints (internal only; never client-callable):

```text
chapterCredits:reserveRecordedChapter { callId }   // missed hold; call must still be at the threshold
chapterCredits:consumeStoppedChapter   { callId }   // exact teardown, sealed ledger, verified retention and outbox
chapterCredits:releaseCancelledChapter { callId }   // terminal closed call + no retained work
chapterCredits:refundPolicyOperation   { callId, policyOperationId, reason }
chapterCredits:reconcileOwner          { ownerUserId }
```

Run a repair only after reading the call, chapter, recording, ledger and account rows. The helpers
re-read the persisted evidence. Consumption repair also rechecks retention authority and compares
the current complete inventory and ledger with the immutable boundary. Recover missing work via
its owning handler and use the repair entrypoint only once the full settlement proof agrees.

## Observability

Convex writes content-free audit rows with `targetType: "chapter_credit"`:

- `chapter.credit.reserved` — reserve operation key;
- `chapter.credit.consumed` — consume operation key;
- `chapter.credit.released` — release operation key;
- `chapter.credit.refunded` — policy operation ID and reason.

No audit metadata contains child names, story text, room names, participant identities, tokens,
signed URLs, or provider payloads.

## Environment and safety

The ledger requires `APP_ENV` to be `development` or `test` and to equal the call environment; any
other value denies every operation. There is no production path, fallback, cookie, session, or
anonymous route. No secret is needed by this module. Do not run these helpers against production
data, and never use real child data in tests.

## Verification

```bash
corepack pnpm typecheck:convex
corepack pnpm --filter @storytime/web typecheck --incremental false
corepack pnpm --filter @storytime/web exec vitest run tests/chapter-credit-deletion.test.ts tests/chapter-credits.test.ts tests/chapter-deletion.test.ts tests/chapter-purge.test.ts
```

The focused suite covers: final-credit reservation and net measurement, duplicate replay,
concurrent competing starts, stale call/chapter snapshots, wrong entitlement/profile owner,
inactive plan/family/profile/call, wrong environment, insufficient balance, pending deletion,
ambiguous open calls, transaction rollback (including audit failure), consume-before-`STOPPED`,
consume exactly once, missing/not-stopped recording, release with no work, release denial with
retained work, release after consumption, idempotent policy refunds, second-refund denial, malformed
policy IDs, refund rollback, and reconciliation/counter-drift/account-missing cases. No sleeps,
network, provider, or real data are used.

## Known gaps in this slice

- Chapter finalization retries via its own indexed recording cron. Owner balance reconciliation
  remains an internal query for operations and tests.
- Call creation and inbox admission still compare raw `remainingAdventureCredits`; they should use
  `chapterCreditAvailable` so an unavailable family is not offered a call it cannot start.
- Grants, renewals, expiry, payments, checkout, and subscription webhooks are out of scope. Refunds
  are manual internal policy operations only.
- This is sandbox dev/test evidence only. No deployment, live provider, real child data, or
  production release is claimed.
