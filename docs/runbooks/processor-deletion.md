# Synthetic chapter processor deletion

Use this procedure for synthetic chapter deletions in `development` or `test`. A processor
receipt covers one registered target. Local replay storage removal, capture-source finality and
closure, call and recording shutdown, and identity/account metadata cleanup require their own
evidence. See the [chapter purge worker](chapter-purge-worker.md) and the
[privacy specification](../security-privacy.md#15-deletion-and-export).

## Inventory a synthetic turn

1. In isolated Convex with `APP_ENV=development` or `test` and a non-production `NODE_ENV`, set
   `CHAPTER_TURN_PROCESSING=synthetic` and opt in on the server with
   `STORYTIME_SYNTHETIC_PROCESSOR_RETENTION=delete` or `expiry`. Unset the retention setting for
   the default nonretaining mock. An empty string or any other value suppresses ready-job
   listing and refuses worker leases and heartbeats. The retention setting is separate from
   the deletion worker opt-in.
2. Obtain a new authorized worker lease for a submitted synthetic turn. The lease mutation
   appends one `{ attempt, mode, targetDigest }` entry to `chapterTurnJobs.processorRetention`
   before returning the lease. Each entry covers the fixture processor for the entire turn
   attempt and records a possible retention obligation even if the worker never runs or
   settles. The digest is lowercase SHA-256 of
   `JSON.stringify(["storytime:synthetic-turn-retention:v1", job.environment, job.chapterId, job._id, attempt, mode])`.
   Active-lease replay and heartbeats add no entries. A new attempt after lease expiry or retry
   uses the setting in effect for that attempt. Settlement, restart, and opt-out leave saved
   obligations in place. Opt-in never backfills a prior lease or infers retention from an older
   job without saved inventory.
3. Request authorized deletion and let chapter purge reach `wait`. The request, quarantined
   (`DELETING`) chapter, and call must agree on scope and sandbox environment. Purge scans saved
   turn jobs in bounded `by_chapter` pages and registers each validated obligation idempotently.
   Scan progress is saved across restart. The scan runs even after the retention setting is
   unset. To exercise this path, start with an unleased turn job, claim the lease, and let purge
   create the target before running the deletion worker. Use the generated target to bind the
   fixture record and inspect stored confirmation before expecting content purge.

## Set up the deletion worker

1. For other explicitly known synthetic fixture targets, use the internal Convex mutation
   `processorDeletion.registerTarget` with `deletionId`, `chapterId`, a lowercase SHA-256
   `targetDigest`, and mode `delete` or `expiry`. Register before purge reconciliation enters
   `content`. Exact registration reuses the target while the request is active. A conflicting
   mode or a new target after that boundary is rejected. Saved turn obligations use the
   automatic path above. The worker consumes registered targets for one deletion.
2. In the fixture harness, supply `bootWorker` with `processorDeletion: { deletionId, records }`.
   The caller owns the fixture records, keyed by the server-issued operation digest. Each record
   binds the target digest and mode and supplies `requestState`, `requested`, and `absenceVerified`.
   Keep request state and the independently controlled absence evidence in the same caller-owned
   map across worker restarts within the harness. The in-memory map is lost when its owning process
   exits. For an offline run, inject the harness transport through `fetchRequest`.
3. Set `STORYTIME_PROCESSOR_DELETION=1` with worker `APP_ENV` and `NODE_ENV` each set to
   `development` or `test`. Use the matching sandbox `APP_ENV` on Convex, a `CONVEX_SITE_URL`
   for that service, and the same dedicated `PROCESSOR_DELETION_WORKER_SECRET` on both sides.
   The client requires 32–512 visible ASCII characters with no whitespace. Leave the flag unset
   or set it to `0` to disable the loop. Environment variables alone leave the fixture dependency
   unsupplied. The no-argument autostart fails startup if the processor loop is enabled.

The sandbox transport exposes authenticated JSON POST operations under
`/internal/processor-deletion/`. `claim` takes `{ deletionId }` and returns a claim or `null`.
`authorize` and `heartbeat` take `{ lease }` and return booleans. `settle` takes
`{ lease, result }` and returns `committed`, `duplicate`, or `stale`. Registration is internal
to Convex. The HTTP boundary is available only with sandbox `APP_ENV`, and the client requires
an allowed Convex Site origin and binds leases to the injected deletion ID.

## Read the evidence

- A `requested` or `executed` receipt, or `expiry_pending` for expiry mode, moves an accepted
  request to `verify`. The target remains open. In `verify`, the fixture adapter checks its own
  recorded request and absence evidence without issuing a deletion.
- `confirmed` or `expiry_confirmed` requires a fresh authorized verification lease and a matching
  deterministic evidence digest. The server binds settlement to the target, operation, mode, and
  attempt. For expiry, the server also requires the deadline, set two minutes after synthetic
  registration, to have passed. Elapsed time alone leaves verification pending until the fixture
  provides absence evidence. The two-minute window is a fixture setting.
- A `committed` or `duplicate` settlement can acknowledge a nonfinal outcome. Inspect the stored
  target state and settlement before reporting confirmation. An open target keeps purge at
  `wait` and the request at `purging` when other gates are clear. A dead-lettered target or
  invalid or conflicting saved inventory keeps deletion `partial`. In `content`, purge rechecks
  each bounded batch of turn jobs before erasing it. A missing target or mismatched confirmation
  preserves the jobs and leaves deletion `partial`. With all registered targets confirmed,
  normal chapter reconciliation still checks its other gates before reporting `completed`.

## Recover or stop

- Check the redacted target state, phase, attempt, and `dueAt` in the synthetic control plane.
  The loop polls every two seconds and heartbeats every 15 seconds while a claim is active. A
  claim has a 60-second lease, renewable up to five minutes from claim time. A failed or
  unconfirmed heartbeat aborts lease-scoped work. An interrupted claim becomes eligible again
  when the lease expires, subject to the attempt limit. An accepted nonfinal settlement is due
  again after five seconds or at the expiry deadline if that is later.
- On a lost settlement acknowledgement the worker retries the same command once. After a lost
  lease, the next claim uses a new attempt with the same operation digest. The request phase
  checks the existing request first and authorizes again before issuing a request if the lookup
  confirms none exists. Keep the fixture records intact to exercise this recovery. Stale authority
  and ambiguous lookups leave the target pending for queue recovery.
- The worker logs fixed event names (`lease_lost`, `invalid_claim`, `invalid_receipt`, `retryable`).
  Check sandbox wiring, fixture bindings, and the server lease when these recur. Record only
  content-free outcome metadata. Keep secrets, provider locators, response bodies, and family
  content out of evidence and support logs.
- A missing or mismatched fixture record leaves the registered target without proof. Restore
  the original operation binding and independently verified fixture evidence when available.
  If inventory validation or the content recheck keeps the deletion partial, preserve quarantine
  and the saved obligations and escalate with redacted metadata. Never fabricate confirmation,
  remove an obligation to clear a hold, or insert a target after the content boundary.
- `unsupported` dead-letters immediately. An unconfirmed target dead-letters when its eighth
  attempt settles without confirmation, or when an exhausted claim next becomes due. Keep
  quarantine and receipts intact and escalate through the deletion support process. The current
  worker exposes no dead-letter reopen operation.
- To stop, abort the host signal or use `SIGINT` or `SIGTERM` and wait for the worker to exit.
  For the next boot, unset the opt-in or use `0` to keep it disabled. Stopping aborts polling and
  lease-scoped work. Unsettled claims recover by lease expiry. Preserve the caller-owned fixture
  state for an in-process restart.

Fixture confirmation establishes synthetic request and verification behavior for registered targets.
Automatic inventory covers only opted-in synthetic worker turn attempts. Production still requires
provider-specific discovery and target registration, supported deletion or retention controls,
complete target inventory, and live downstream absence or expiry evidence. See the canonical
[deletion states](../state-machines.md#11-deletion-job) and
[deletion acceptance tests](../acceptance-test-plan.md#48-deletion-and-privacy).
