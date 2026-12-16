# Chapter purge worker

Enable `STORYTIME_CHAPTER_PURGE=1` only for synthetic runs. Set `APP_ENV` and `NODE_ENV` to `development` or `test`. Configure the worker and its synthetic Convex service with the same dedicated `CHAPTER_PURGE_WORKER_SECRET`. Set `CONVEX_SITE_URL` to that service and `STORYTIME_REPLAY_ROOT` to the same dedicated private sandbox used for writes. To enable source closure, also set `CHAPTER_CAPTURE_SOURCE_ROOT` and `CHAPTER_CAPTURE_PRODUCER_STATE_ROOT` to the roots used by the cooperating synthetic producer. See [private replay storage](private-replay-storage.md) for root isolation and cleanup.

For marked illustrations use Node 22.23.1 and Corepack pnpm 9.15.9 with the
[original marked root and expected store ID](private-replay-storage.md#provision-the-illustration-store).
Set `APP_ENV` and `NODE_ENV` to the same value, set `AI_MODE=mock`, leave
`R2_BUCKET_PRIVATE` unset, and use the sandbox's bare loopback HTTP origin for
`CONVEX_SITE_URL`. Set `STORYTIME_WORKER_AUTOSTART=1` and run
`corepack pnpm --filter @storytime/worker dev` to start the configured lane.

The worker reads bounded pages and claims one exact target per eligible deletion in each page. An unavailable claim, lease renewal or reconciliation leaves that deletion for a later pass. The worker continues through the page and preserves its continuation across the polling delay. After lease renewal, the private storage adapter checks the key, body length, digest and any pinned version. The mutation requests fresh authorization from the deletion service. When a write intent has no version receipt yet, the worker can remove a matching installed body or fence the absent key. The fence prevents a staged writer from installing that key later. If any unpublished candidate cannot be accounted for, the worker records a retryable outcome.

- `target_deferred` means the worker recorded a mismatch or a retryable failure. Keep the chapter quarantined. Review the target state, lease and any competing references in the sandbox control plane before resuming.
- `receipt_unconfirmed` means the durable receipt could not be confirmed. Let the lease expire and the queue reclaim it. A reopened worker can obtain fresh authorization for the already absent key and prove the fence before recording a new receipt.
- `service_unavailable` means the worker could not finish a queue operation. Check the synthetic service, environment, dedicated credential and transport configuration. The worker retries polling and writes only fixed event codes to logs.

An object receipt requires an absent fenced key and reconciliation of its unpublished candidates. For ambiguous legacy candidates, use the offline cleanup procedure in the [storage runbook](private-replay-storage.md#cleanup-and-recovery) after stopping sandbox writers and reconciling their intents. A read-only capture probe records whether the cooperating producer has sealed verifiable finality evidence for the exact spool entry. A subsequent closure requires a fresh lease and deletion authorization before the adapter removes the entry and the service can record removal. Direct-write spools and unresolved live provider targets remain pending.

## Reconcile a saved illustration and replay

Request deletion through the authorized sandbox chapter flow. Check quarantine
and gateway denial, then reconcile the marked source WebP and the independent
composition targets, including the copied WebP, any catalogue PNGs, captions and
replay MP4. A marked source claim binds the original store ID. On store drift,
keep the deletion pending, restore the original configuration and physical root,
and let the worker obtain fresh authority and retry. Absence in another root
cannot close the claim. A legacy unmarked source with a pinned version uses the
existing exact-target purge path. An unmarked source reservation without a version
has insufficient provenance for automatic purge and remains partial. Keep its
stored identity and quarantine intact for reconciliation.

Run the offline fixtures to check source recovery across retry and reconciliation
of source and derivative targets.

```powershell
corepack pnpm --filter @storytime/web exec vitest run tests/chapter-illustration-lifecycle.test.ts tests/chapter-replay-illustration-purge.test.ts --no-cache
```

The operator-owned `STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT` is a separate fixture.
Stop the turn worker and remove the synthetic fixture under its own scratch root
when finished. Chapter object receipts do not cover it.

To stop the executor, disable `STORYTIME_CHAPTER_PURGE` and restart the worker. Keep quarantine, receipts and tombstones intact so cleanup can resume safely. A storage tombstone deliberately prevents reuse of a deleted test key.

Downstream processor confirmation uses a separate synthetic worker and evidence path. See [synthetic chapter processor deletion](processor-deletion.md) for fixture registration, verification, and recovery when registered processor targets hold chapter reconciliation.
