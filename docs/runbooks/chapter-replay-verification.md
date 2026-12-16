# Chapter replay verification

ST-511 verifies synthetic dev/test MP4 and WebVTT objects in private storage. The staging verifier returns evidence for the current render lease. The final verifier independently reopens both destinations before the publication transaction uses its version-bound evidence.

## Inputs and authority

- Rebuild the closed-chapter manifest from current server authority and compare it to the candidate. Confirm the exact lease, attempt, manifest version and digest, and render staging ID before reading any object.
- Use checksums and byte lengths computed from the local render and write-once versions returned at staging. Keep this expectation separate from object storage reads. Require the storage adapter to attest the exact key, immutable version, content type, private access, and gateway-only delivery before consuming bytes. Derive these properties from trusted storage configuration and the versioned object, with the current lease authorization.
- For final verification, load the previously verified staging receipt and the destination versions recorded under the current lease. Match both final keys to the manifest output and both final lengths and checksums to the staging receipt before opening either destination. Read the pinned destination versions with the same checks used in staging.
- Recheck authority before opening the MP4, after reading it, and after decode and scratch cleanup. A changed receipt or destination version, expired lease, or deletion/quarantine invalidates the evidence. The publication transaction must check these conditions again and pin the verified versions.

## Checks

- Stream both assets through SHA-256 and require their exact independently expected lengths. Enforce a 768 MiB video limit, a 1 MiB caption limit, a 30-minute timeline limit, and a five-minute verification deadline.
- Require one ordered UTF-8 WebVTT cue per approved manifest caption, with the exact speaker label and interval. A chapter without scene captions uses a header-only sidecar.
- Require the manifest's 1280×720 H.264 at 30 fps and 48 kHz AAC audio in MP4. The renderer uses one YUV 4:2:0 video stream and one mono audio stream.
- Decode every audio and video frame with FFmpeg in strict error mode. Measure decoded frame timestamps and durations on the same timeline. Both starts must be within 250 ms of zero, both ends within 250 ms of the manifest duration, and A/V skew at the start and end and the change in skew each within 250 ms. Check frame continuity across both streams.
- Keep downloads out of tool input protocols. Use a service-private scratch directory and allow FFmpeg/ffprobe to read the local MP4 only, with external MOV data references disabled. Remove the owned file and empty directory before returning evidence.

Timestamp checks measure timing in the rendered streams. Synthetic playback with source audio and visual markers is needed to verify the renderer preserves the alignment of content during mixing, padding, or other transforms.

## Failure handling

- Retry authority service outages, object read failures, tool availability failures, timeouts, and scratch failures under the existing job lease policy. Correct the toolchain or scratch permissions before retrying a persistent runtime failure.
- Treat checksum, length, duration, sidecar, stream, decode, sync, or private-policy failures as rejected evidence. Reconcile the failed attempt and its exact object versions through the caller's job and private storage lifecycle. A final object that fails verification is ineligible for publication.
- A cancelled operation or changed authority produces no evidence. A clean retry starts from a current authorized receipt.
- Record stable failure codes only. Keep captions, decoded media, object keys, local paths, provider errors, and tool output out of logs and analytics.

Synthetic tests use local FFmpeg and ffprobe. Run `corepack pnpm --filter @storytime/worker test:unit` and `corepack pnpm --filter @storytime/worker typecheck` under Node 22.
