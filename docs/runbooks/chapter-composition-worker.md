# Chapter composition worker

The worker polls the Convex composition outbox and the orphan queue in an explicitly enabled synthetic development or test environment.
See the [composition queue runbook](chapter-composition.md) for lease and retry semantics.

## Start a sandbox worker

Set the following in the worker service environment.

| Variable                                       | Purpose                                                                              |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `STORYTIME_WORKER_AUTOSTART=1`                 | Starts the worker entry point                                                        |
| `STORYTIME_CHAPTER_COMPOSITION=1`              | Enables the composition and orphan loops                                             |
| `APP_ENV`, `NODE_ENV`                          | Set both to `development` or both to `test`                                          |
| `CONVEX_SITE_URL`                              | Explicit Convex HTTP origin for the synthetic environment                            |
| `CHAPTER_COMPOSITION_WORKER_SECRET`            | Dedicated server-only bearer credential shared with the Convex HTTP action           |
| `STORYTIME_REPLAY_ROOT`                        | Absolute private sandbox storage directory shared with authorized readers            |
| `STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE` | Expected ID of the provisioned store for linked WebP inputs                          |
| `CHAPTER_COMPOSITION_SCRATCH_ROOT`             | Existing absolute service-private directory for temporary rendering and verification |
| `CHAPTER_COMPOSITION_FONT_PATH`                | Absolute path to a trusted TrueType font                                             |
| `COMPOSITION_CONCURRENCY`                      | Composition lanes, between 1 and 8. Defaults to 1                                    |
| `FFMPEG_PATH`, `FFPROBE_PATH`                  | Optional trusted tool paths for the installed FFmpeg build                           |

Run `corepack pnpm --filter @storytime/worker dev` with Node 22.23.1, Corepack pnpm 9.15.9 and FFmpeg/ffprobe 8.1.1. The private root must be outside publicly served directories. Keep real family media out of this sandbox. Deploying the worker for production requires a separately approved live adapter and production composition verification.

The claimed chapter must already have sealed raw track receipts. For an offline run, seed the matching immutable track versions in the sandbox private root before claiming the chapter.

## Compose with a saved illustration

Use the [pre-provisioned store](private-replay-storage.md#provision-the-illustration-store)
and matching store ID in Convex and the composition worker. The marked lane
also requires explicit `AI_MODE=mock`, an unset `R2_BUCKET_PRIVATE`, and a bare
loopback HTTP `CONVEX_SITE_URL`. The [turn worker](chapter-turn-worker.md) must
have saved, reviewed and linked the exact source with current authority. Feed
composition the sealed tracks and ordered ledger for that chapter through the
registered queue.

The composition plan permits up to 48 scene and caption cues. An unlinked scene
retains its catalogue PNG, and captions keep their separate WebVTT sidecar.
For a marked link the worker checks the store and current authority, verifies
and decodes the pinned source, then copies the exact bytes to the attempt's
private `.webp` scene asset. Render and final verification check the replay
before the queue can publish `READY`. A linked legacy reference without a store
ID remains unmarked. It cannot use the marked replay reader or silently switch
to catalogue art.

Run the queue and media fixtures without starting a service.

```powershell
corepack pnpm --filter @storytime/web exec vitest run tests/chapter-composition.test.ts --no-cache
corepack pnpm --filter @storytime/worker exec vitest run src/jobs/chapterReplayIllustration.media.test.ts --no-cache
```

The queue fixture exercises authority and `READY` settlement. The media fixture
checks the exact WebP copy and decoded MP4 scene content in a mixed linked and
unlinked chapter. Live egress, production storage and physical-device playback
require separate verification.

## Recovery

- A missing worker leaves the outbox pending. Start the worker and verify the queue reports a claim and lease renewal.
- An interrupted worker can leave private objects with registered intents. The queue releases expired leases for retry and assigns orphan cleanup. The orphan lane checks the exact version and writes a permanent tombstone for an authorized missing key before acknowledging cleanup. A late writer cannot install an object at a tombstoned key.
- A lost commit acknowledgement triggers one retry of the same verified evidence. If the result is still uncertain, use authoritative queue state to distinguish a committed replay from an expired attempt.
- Rejected authority aborts the job and prevents publication. Verify current chapter, consent, membership and deletion state in the control plane.
- A missing marker, drifted store ID or invalid linked asset can block claim or composition. Restore the original settings and root, then retry through the queue with current authority. Preserve existing attempts and receipts for reconciliation. A linked read failure cannot publish a substitute scene.
- A repeated `orphan_unavailable` warning can indicate storage metadata disagrees with the registered digest or size. Investigate the queue and storage metadata before changing any object. Cleanup requires an authorized exact version and protects referenced objects.
- To stop new work, unset the composition flag and restart, or send SIGTERM. The active loop cancels local work and the queue retains recovery ownership. Keep the private root and durable queue intact.

Worker warnings contain fixed event names. Keep private object keys, credentials, captions and media out of incident notes and logs.
