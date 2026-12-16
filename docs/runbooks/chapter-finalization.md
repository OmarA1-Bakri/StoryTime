# Chapter finalization recovery

The synthetic `development` and `test` coordinator is internal. Recording stop, permission
revocation, exact provider-room absence, and a verified retained inventory are separate evidence.

## Call closure

Recording stop, revocation confirmation, exact room shutdown confirmation, and each verified
retention commit schedule `chapterFinalization:reconcile` with the recording ID. When recording
has stopped, no segment remains live, and the matching revocation and room teardown receipts
are confirmed, the mutation advances the call from `ENDING` to `ENDED` once. It records the
end time and version and preserves the authority revision that already blocked new joins.

The minute cron walks indexed due entries and older unarmed `stopping` or `stopped` recordings in
bounded batches. It moves each due time before scheduling the reconciliation so one unresolved
recording cannot keep the rest of the batch waiting. The recording path also re-arms retryable
permission revocation after a lease expires. Scheduled and manual runs use the same checks.

## Retained chapters

A closed call can leave a chapter in `RECOVERING` with its credit reserved. Inspect the exact
recording, permission revocation and room shutdown receipts first. Then inspect the stopped
historical segment inventory, the private verification job for every segment, and the ordered
setup and turn ledger. The snapshot requires four logical streams and a terminal baton lock with
no resume or turn work pending. A stopped egress with a missing object key or verification
receipt keeps the chapter in recovery. A previous or replacement track cannot satisfy a missing
historical segment. A ledger or snapshot above the coordinator's bounded transaction limits
also stays in recovery for operator investigation.

Once every proof passes, one mutation seals the ledger and verified inventory into
`chapterReplayBoundaries`, inserts one `COMPOSE_REPLAY` row in `chapterCompositionOutbox`,
sets the chapter to `STOPPED`, and consumes its reserved credit. If the credit cannot settle,
the four writes roll back as a unit. The call remains closed after its independent teardown.

A closed call whose historical segment and story records establish that no work was dispatched
can move to `CANCELLED` and release its hold. Both actions commit in one mutation. Open leases,
dispatched capture, an ambiguous inventory, and a deletion request prevent automatic release.

## Retention blocked after member removal

A removal receipt confirms scoped access revocation and schedules shutdown. Confirm recording stop,
permission revocation, and exact room teardown separately. An `ENDED` call can still have a
`RECOVERING` chapter with no composition outbox or replay. An authorized owner can see
`RECOVERABLE_FAILURE` in the Vault while private replay consent is current. The removed adult
remains denied, and consent expiry can hide the recovery entry from the owner's Vault.

Check candidate discovery across its pages and inspect the verification job state for the exact
historical inventory. An empty candidate page can occur when jobs already exist. If there are no
candidates and no jobs, check whether authority blocks admission before treating it as a worker
delay. Retention requires both original adults to retain profile access and their bound devices
to remain active. It also requires the original consent grant and version to remain current for
child sessions, chapter capture, and private replay, with no applicable deletion hold.
Eligible pending or retryable jobs follow [private segment retention recovery](chapter-retention-convex.md).
When removal blocks authority, treat recovery as blocked for as long as that condition holds and
escalate through the consent or access workflow with counts, normalized status, and an opaque
correlation ID. Preserve revocation and the original bindings. A retry or a newly issued grant
cannot supply the original authority.

An open `RESERVE` remains unsettled. A missing job or elapsed time supplies no settlement
evidence. Use [chapter credit reconciliation](chapter-credits.md) and escalate unresolved holds
to the entitlement policy owner. If an authorized deletion quarantines the chapter, access is
blocked immediately and purge and reconciliation continue independently. The ledger can report
`orphaned_reservation` with reason `chapter_quarantined` while the chapter is `DELETING`.
Preserve the ledger entry and track erasure through [chapter deletion recovery](chapter-deletion.md)
under the [deletion and credit state machines](../state-machines.md#11-deletion-job).

## Operator recovery

1. Check the call, chapter and recording links and versions. Inspect the separate revocation and
   shutdown intent state and attempt histories. An exact room receipt comes from the existing
   room shutdown handler. Use [chapter room shutdown recovery](chapter-shutdown.md) for its retry.
2. For stopped calls in recovery, inspect segment evidence and consent/deletion state. Resolve
   evidence through the appropriate transport, consent, or retention workflow. Use
   [chapter credit reconciliation](chapter-credits.md) for a ledger or entitlement failure.
3. Run the internal `chapterFinalization:reconcile({ recordingId })` after restoring proof.
   Review the chapter, credit and outbox rows together. An interrupted or duplicate invocation
   should leave one call closure and at most one terminal credit movement.

This outbox hands durable inputs to the composition stage. `READY` requires a separately
verified and published private replay. Use synthetic fixtures only.

A composition claim must revalidate the outbox ID, attempt and manifest version, boundary ID,
environment, family, profile, call, chapter and recording, and their authority and resource
versions. Recheck consent and deletion before reading inputs and before publication. Use the
sealed event range and recording timebase, the private object keys and immutable versions, and
the receipt checksums and lengths. Resolve approved scene and caption assets under the same
authority before presenting a render manifest.
