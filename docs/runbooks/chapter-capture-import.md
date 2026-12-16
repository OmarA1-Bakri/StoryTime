# Import synthetic chapter capture

Use the dev/test capture worker with a private synthetic spool and private immutable storage outside the checkout. The importer reads the spool. Reserve spool writes for the trusted producer and authorized purge worker. Configure `STORYTIME_CHAPTER_CAPTURE_IMPORT=1`, the absolute `CHAPTER_CAPTURE_SOURCE_ROOT`, and the rest of the [capture and retention worker settings](chapter-retention-loop.md). Provision the synthetic session and capture manually through the sandbox workflow.

## Prepare the producer inputs

1. Wait for the authorized server `capture-list` workflow to report the registered historical segment as stopped with its exact opaque object key, valid byte length, and duration. Continue through paginated results, including empty pages with a cursor. Missing transport facts keep the segment held until provider reconciliation supplies them.
2. Prepare a UTF-8 JSON file of at most 16 KiB with exactly two top-level properties, `candidate` and `evidence`. The [producer schema](../../apps/worker/src/jobs/syntheticCaptureProducer.ts) and [manifest schema](../../packages/validators/src/chapterCapture.ts) define the accepted fields. Keep the JSON and the finalized synthetic track as separate regular files outside the spool and trusted state directories.
   - Copy the stopped server candidate's `environment`, `familyId`, `chapterId`, `callId`, `recordingId`, `segmentId`, `role`, `source`, `participantSid`, `trackSid`, `egressId`, `generation`, `transportAttempt`, `authorityVersion`, `objectKey`, `objectKeyPrefix`, `recordingStartedAt`, `recordingStoppedAt`, and `file` with `sizeBytes` and `durationMs`.
   - Supply an independently produced schema-version 1 recorder manifest as `evidence`. The identity fields through `objectKey` must match the candidate. Include `firstSampleAt` in milliseconds on the same clock as the persisted recording boundary, and `expectation` with `kind`, `codec`, `container`, `timebase`, `durationMs`, `durationToleranceMs`, `sizeBytes`, and lowercase hexadecimal `sha256` of the finalized bytes. Microphone tracks use `audio` and camera tracks use `video`. Use timing measured by the recorder. Import arrival, spool publication time, and FFmpeg probe results cannot supply the first-sample timestamp.
3. [Publish through the explicitly opted-in synthetic CLI](chapter-capture-closure.md#configure-the-synthetic-producer). It uses the supplied track file as input and computes spool filenames from the environment and egress ID. Manual `.body` and `.json` pairs lack producer finality and can leave closure at `provider_pending` even after import.

## Hand off to retention and purge

The importer matches the published manifest to the server candidate, requests a durable server intent for the exact private target, and checks that intent again before opening the body. Storage verifies the byte count and SHA-256 before installing the immutable version. Admission uses the intent and exact installed version under current authority. Wait for the separate retention verifier to probe and decode that version and commit its receipt. For quarantined targets, let the [authorized purge worker](chapter-purge-worker.md) reconcile the sealed spool and private objects using their exact target identities.

## Recover a held capture

- Missing or mismatched transport facts, manifest, or bytes leave the segment held. Restore consistent independent evidence and retry through the worker queue. Investigate using normalized hold codes without logging keys, local paths, media, or manifest contents.
- After installation and before admission, retry with the same candidate and manifest. The worker checks the same durable intent, rehashes the installed version and retries admission. The original body is unnecessary for this path.
- When authority is unavailable, leave the target to purge reconciliation. The pre-write intent must remain visible even if the worker never received a version. Purge may tombstone a missing key and can reconcile an installed version from that same intent. Keep the spool claims and trusted state available for [exact source closure](chapter-capture-closure.md#verify-closure-and-recover). Account for the operator's separate disposable input files during sandbox cleanup.

This procedure exercises the dev/test boundary. Live provider attestation, private source integration, and source deletion require their own verified adapters and release evidence.
