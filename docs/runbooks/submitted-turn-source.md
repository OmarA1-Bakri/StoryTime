# Synthetic submitted-turn source

This in-process development and test probe exercises the exact audio boundary without a network, microphone, provider account, or real family media. Use Node 22, Corepack pnpm 9.15.9, FFmpeg, and ffprobe. The tools use local files in a service-private scratch root.

1. Start one `createSyntheticSubmittedTurnSource` for the confirmed chapter microphone track. Bind the environment, call, chapter, recording, segment, speaker role, participant SID, and track SID. Supply the independently observed first PCM sample position on the recording-relative millisecond clock and its sample rate. The synthetic harness controls that clock before submission.
2. Advance the live producer with its sample counter and frame sample count. It generates signed 16-bit mono PCM itself. A skipped or repeated position invalidates the capture. Keep one bounded producer per capture and cancel its lifecycle whenever its chapter authorization is lost.
3. Resolve the existing producer when the worker acquires the submitted-turn lease. Pass the exact server seal and a fresh authorization callback. The callback checks the live lease, consent and recording acceptance, handoff and confirmed microphone, and deletion precedence. The reader rechecks the seal before verification and before and after clipping.
4. Use only the returned clip for processing. Hold the read abort signal for the entire consumer lifetime and call `dispose()` in a `finally` block after the last use. Capture memory is cleared on every accepted read path. Cancellation, expiry, or disposal wipes a delivered buffer in place. Scratch belongs to the verifier and clip helper and is removed before delivery.

The source accepts up to 60 seconds of synthetic PCM and expires 90 seconds after creation. A producer with no independent sample-zero observation, incomplete coverage, or an invalidated frame sequence cannot supply audio. A source consumed by a read cannot be recovered after a process restart. The resolver must surface its absence and follow the lease's failure policy. Never recreate the source from submit metadata, egress timestamps, or raw replay tracks.

Run `corepack pnpm --filter @storytime/worker exec vitest run src/providers/storage/SubmittedTurnSource.test.ts`. Verify sample equality, authorization failures, and removal of scratch files. Record only sanitized failure codes and verification counts.

Standalone startup requires an explicitly injected synthetic producer resolver. Production enablement needs independently measured transport sample-zero and continuity evidence, a trusted live microphone integration, and separate provider and release verification.
