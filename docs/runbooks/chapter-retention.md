# Private chapter input verification

The worker boundary in `apps/worker/src/jobs/chapterRetention.ts` is exercised with synthetic dev/test data. It requires a trusted lease reader, a private version-addressed object reader and an atomic receipt writer. Wiring those adapters to a durable queue and private storage requires separate integration work. A stopped transport with a null object key remains held. See [private chapter segment recovery](chapter-segments.md).

## Evidence required for a receipt

- Bind the lease to the exact job, attempt and expiry. Bind retention authority to its current version and the expected environment, family, chapter, call, recording, segment, participant role, source, track SID, egress ID, private object key and immutable object version. Bind the segment generation and trusted recording-relative offset as well.
- Supply the expected byte count, SHA-256, codec, container, timebase and duration from an independent trusted source. Storage HEAD can confirm the object version and size. Probing the downloaded file verifies its media characteristics. An explicit zero offset is accepted only when trusted timing supplies it.
- Check fresh authority before opening the pinned object and before requesting the commit. Both HEAD and read must attest to the same private immutable version and size. Abort must release an opened body even if validation fails before iteration.
- Require the server to compare the whole fence and current authority atomically, check lease expiry against its own clock, and reject quarantined, revoked, cancelled or superseded work. Commit the exact receipt once. A retry can return the existing receipt when that job has a current matching lease and authority and the receipt still matches its expected input.
- Publish to downstream manifest building from a trusted committed receipt. The exported parser validates receipt shape. The manifest builder still needs chapter closure, all four logical streams and the ordered closed ledger.

## Failure and recovery

- For missing or stale lease evidence, leave the segment held. Let the authoritative job owner reconcile, renew or replace the lease under its own attempt and backoff policy. A returned failure is a local outcome. A durable failure or retry transition also requires the job owner's lease fence.
- For missing or changed private object metadata, checksum or byte count mismatch, incompatible media facts or failed decode, withhold the receipt. Reconcile the exact egress, storage version and independently supplied facts in the authorized sandbox. Keep the object pinned to its recorded version throughout investigation.
- A timeout or lost acknowledgment leaves the outcome uncertain if an atomic commit was already in flight. Re-read through a freshly authorized lease and reuse an exact committed receipt if present. Revocation and deletion are decided by authoritative state at the commit boundary.
- The verifier uses isolated scratch and removes it before committing evidence. If scratch cleanup fails, withhold the receipt and clean the isolated worker scratch through the deployment's authorized procedure. Use normalized failure codes in operational logs. Keep raw bytes, object keys, origin URLs, provider diagnostics and credentials out of logs and tickets.
