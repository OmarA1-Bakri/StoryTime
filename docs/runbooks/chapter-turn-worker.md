# Synthetic submitted-turn worker

Use this lane for synthetic acceptance. For a file-backed source or marked
illustration store, set `APP_ENV` and `NODE_ENV` to the same value (`development`
or `test`), set `AI_MODE=mock` explicitly, and leave `R2_BUCKET_PRIVATE` unset.
Set `CHAPTER_TURN_PROCESSING=synthetic` and the same dedicated
`CHAPTER_TURN_WORKER_SECRET` in the worker and its synthetic Convex service.
Set the worker's `CONVEX_SITE_URL` to the bare loopback HTTP origin of that
service (`http://localhost:<port>` or `http://127.0.0.1:<port>`). The queue uses
bearer-authenticated POST requests under `/internal/chapter-turn/`.

## Seed the standalone worker

Use Node 22.23.1, Corepack pnpm 9.15.9 and FFmpeg/ffprobe 8.1.1. On Windows the
filesystem checks depend on path and open-handle identity agreeing. Use the
verified Node patch when diagnosing an identity failure.

Run this PowerShell example from the repository root in an isolated test shell.
Set `$env:STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT` to an existing, empty, canonical
absolute directory outside the checkout with a service-private ACL. The helper
writes `submitted.wav` and `synthetic-turn-v1.json` in that directory. For a
queued test, take the seal fields from the authorized synthetic submission and
use its exact recording-relative interval. The IDs below form an offline fixture
and do not enqueue a turn.

```powershell
$env:APP_ENV = 'test'
$env:NODE_ENV = 'test'
@'
import { seedSyntheticTurnSource } from './src/providers/storage/SyntheticTurnHost.ts';

const seal = {
  status: 'submitted',
  turnId: 'turn-fixture',
  sealedBatonVersion: 2,
  authorityRevision: 1,
  track: {
    environment: 'test',
    callId: 'call-fixture',
    chapterId: 'chapter-fixture',
    recordingId: 'recording-fixture',
    segmentId: 'segment-fixture',
    speaker: 'remote',
    participantSid: 'PA_fixture',
    trackSid: 'TR_fixture',
  },
  startMs: 100,
  endMs: 200,
};
const sampleRate = 16_000;
const pcm = Buffer.alloc((seal.endMs - seal.startMs) * sampleRate * 2 / 1000);
for (let offset = 0; offset < pcm.length; offset += 2) {
  pcm.writeInt16LE((offset % 1024) - 512, offset);
}
await seedSyntheticTurnSource(process.env.STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT, seal, {
  firstSampleAtMs: seal.startMs,
  sampleRate,
  pcm,
});
'@ | corepack pnpm --filter @storytime/worker exec node --import tsx --input-type=module -
if ($LASTEXITCODE -ne 0) { throw 'Synthetic turn seed failed' }
```

The input is raw mono signed 16-bit little-endian PCM. Sample zero must be at
`startMs` and `sampleCount * 1000` must equal `(endMs - startMs) * sampleRate`.
Use an integer sample rate from 8 to 48 kHz. The fixture is bound to the seal,
directory, exact file stamps and WAV digest. Keep both files in place and leave
them untouched while the worker runs.

To save a reviewed fixture illustration, follow the explicit provisioning in
[private replay storage](private-replay-storage.md#provision-the-illustration-store).
With the sandbox service and source configured, set `STORYTIME_WORKER_AUTOSTART=1`
and run `corepack pnpm --filter @storytime/worker dev`. Startup checks the seeded
source and, when configured, the store marker before polling. A missing or
unseeded source, or a missing, invalid or mismatched store marker, fails startup
without provisioning anything. Without the store opt-in the synthetic lane uses
its catalogue illustration path. Leaving `CHAPTER_TURN_PROCESSING` unset keeps
the turn worker lane off.

## Use an injected producer

A sandbox host calls `bootWorker({ submittedTurnSource, signal })`. Its source
resolver supplies the single-use producer for the exact environment, call,
chapter, recording, segment, speaker, participant and track in the submitted
turn seal. The synthetic producer's recording-relative clock and contiguous
sample frames must exist before submission. Start the producer with
`createSyntheticSubmittedTurnSource` and feed its frame counts from the
independent synthetic clock. Use an existing service-private scratch directory.
The host owns producer lifetime and must propagate cancellation through its
resolver. The worker disposes the producer once it acquires it and disposes the
verified WAV as soon as transcription finishes.

Supply either the injected resolver or `STORYTIME_SYNTHETIC_TURN_SOURCE_ROOT`.
`createSyntheticSubmittedTurnSource` generates its own samples from frame
counters. Use the file-backed source to check byte-for-byte PCM fidelity. With
the turn lane enabled, providing both sources or omitting both fails startup.

## Recover a turn

The lane polls in bounded batches. A server claim binds a job, worker, attempt
and lease token to the submitted interval and authority revision. Heartbeats
renew and recheck that binding throughout processing and before every stage and
settlement. Authority loss and shutdown cancel processing immediately. After a
crash, the server can reclaim an expired lease. An acquired source is single-use.
The file-backed host can open a fresh resolver result for the same unchanged
fixture and seal, with fresh authority. With no remaining exact source, the
server's retry deadline controls when it publishes its reviewed fallback. Stop
the worker before discarding or reseeding an operator-owned PCM fixture.

The marked illustration path reviews the WebP, reserves its write, and confirms
the pinned version before publication. Check the acknowledgement body. HTTP 200
can carry `accepted: false`. If the configured store ID drifts, restore the
original worker and Convex settings and the original marked root before retrying
through the queue. A denied reserve does not grant a PUT, even for a pending
legacy row. A lost confirmation can retry the same fenced receipt without
writing a second image. Leave publication and any abandoned intent to server
authority and the [purge worker](chapter-purge-worker.md).

Provider timeouts, blocked content and malformed outputs settle with normalized
codes and redacted fixture usage. The server owns fallback publication. If a
settlement response is lost, the worker sends the same fenced receipt once more.
It retains no transcript or audio for this retry. The worker's warning carries
only the fixed `chapter_turn_unavailable` event. Investigate the sandbox
configuration, request authorization and queue state without adding family
content, provider payloads, credentials or origin URLs to logs.

## Evidence boundary

Run `corepack pnpm --filter @storytime/web exec vitest run tests/chapter-illustration-boot.test.ts --no-cache`
for the offline registered-handler fixture. It seeds independent PCM, checks
exact bytes at mock transcription, saves one reviewed fixture WebP, and purges
it after restart. The fixture guards against unhandled network calls. Usage
records fixture stages with zero provider cost. Live capture, live provider
execution, production image moderation and private storage, and metering for
interrupted or revoked attempts require separate evidence before real family
data can enter this path.
