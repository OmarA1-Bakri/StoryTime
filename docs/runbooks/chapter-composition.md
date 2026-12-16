# Chapter composition queue

The sealed finalization transaction creates one `COMPOSE_REPLAY` row for a retained chapter.
The worker consumes that row in development or test via `POST /internal/chapter-composition`.
Configure the same dedicated `CHAPTER_COMPOSITION_WORKER_SECRET` on the Convex deployment and
the worker. This route handles service-to-service traffic and returns no-store JSON. It is
disabled outside development and test.

## Execution and recovery

- Claim moves a sealed chapter from `STOPPED` to `COMPOSING`. The manifest projection keeps the
  frozen STOPPED chapter version and the recording-start authority revision in its ledger.
  Claim, load, heartbeat, and commit independently check the later stopped call authority,
  the current family and consent policy, deletion requests, teardown, and immutable raw receipts.
- Each attempt has its own lease and private object keys. A heartbeat extends the lease by up
  to 60 seconds within a 20-minute attempt deadline. The minute recovery cron releases expired
  attempts. Transient failure retries start after 15 and then 30 seconds. The third failed
  attempt dead letters and the chapter displays `COMPOSITION_FAILED`. Authority loss cancels the
  job. The credit settlement stays with sealed finalization.
- A historical STOPPED row missing its credit settlement stays STOPPED and the queue defers
  its next claim. The existing settlement repair can restore the receipt. The queue verifies
  the receipt at claim and commit.
- The worker registers write intents before creating scene art, scene captions, staging output,
  and destination MP4/VTT. Each receipt adds an immutable version to the registered checksum
  and size. The queue checks the scene caption checksum against the reviewed text and its
  sealed interval. Verification of staging authorizes destination intents for the same bytes. The
  verifier independently reads the exact destination versions before submitting a final receipt.
- One Convex transaction inserts the publication, retains its two exact versions, records
  a content-free READY audit event, and advances the chapter and queue. A duplicate commit
  can acknowledge the identical receipt while current authority permits it.

## Orphan reconciliation

An eligible write intent enters cleanup after its original attempt deadline and another
60 seconds. A fresh cleanup lease authorizes one exact version before removal. When a worker
crashes before recording a version, compare the stored object's checksum and length to the
intent before requesting authorization. If the key is absent, obtain authorization and fence it
permanently in the storage adapter under the same serialization used for writes. Report
completion after storage confirms deletion or the absent-key fence. A cleanup response can be
retried for that lease. Published keys are excluded from this cleanup path.

Investigate by opaque chapter or job ID. Inspect queue status, attempt, failure code, deadline,
and object intent state. Keep worker request bodies, scene data, storage keys and credentials
out of logs and issue reports. For a dead letter, preserve the seal and use the recorded failure
code to identify the provider or configuration fault. Automated retries are bounded. This
package exposes no operator command to re-arm a dead letter.

During rollback, stop claiming jobs before reverting worker transport or schema changes.
Retain the expanded schema while any executed queue rows, write intents, or publications exist.
The legacy PENDING row shape stays readable. A rollback that removes the consumer stops forward
progress and preserves the private replay publication and cleanup inventories for reconciliation.
