# Chapter replay rendering

`renderChapterReplay` handles synthetic `dev` and `test` chapters. It rebuilds the supplied manifest against current server authority and requires the current compose lease before reading media. It checks the authority again before staging and after scratch cleanup, before returning a receipt to replay verification.

## Runtime and adapters

- Run under Node 22 with pinned FFmpeg. The local test uses FFmpeg 8.1.1 and requires `libx264`, AAC, and the `drawtext` filter. Set `FFMPEG_PATH` and `FFPROBE_PATH` to the direct executables when `PATH` resolves a package-manager shim. The renderer kills the child process on cancellation, so it must launch FFmpeg itself.
- Give the worker a private, non-backed-up scratch directory on a quota-controlled volume and an explicit, trusted TrueType font. The process accepts local files through fixed demuxers and never sees storage URLs. Restrict worker filesystem and network permissions at the container boundary.
- Bind `readPrivate` to the lease and immutable object version. Fail the read when content is missing, quarantined, unauthorized, or mutable. The renderer verifies SHA-256 and byte length before decoding; storage does not choose the expected values.
- The `stage` adapter consumes both streams and supplies private immutable object versions for the temporary keys. It must enforce create-only writes and current lease, retention, and deletion authority at commit. Return only after both streams have been persisted. Honor abort and remove partial writes. The renderer derives its expected hashes and sizes from local files and passes them to the verifier in the receipt.
- `discard` must be idempotent. It removes only the temporary namespace for that lease, manifest, and staging invocation. A failed delete or worker crash needs staging reconciliation for the expired lease, including partial uploads. Keep temporary versions inaccessible to playback clients.

## Template v1

- The 1280×720 30 fps H.264 MP4 uses a story canvas and two labeled camera tiles. Approved stills change at ledger offsets. Unavailable cameras have explicit placeholders, and a resumed camera starts at its own offset. There is no still frame from an earlier capture during a manifest gap.
- AAC audio is mono at 48 kHz. Each microphone is placed on its own timeline with silence for gaps. The mix uses fixed half gain per microphone, keeping total gain bounded when both speak.
- Each approved caption asset is UTF-8 WebVTT with one plain-text cue that matches the manifest-approved interval exactly. Use `HH:MM:SS.mmm` recording-relative timestamps and omit inline markup, cue settings, and comments. The renderer applies the approved speaker label to both the burned-in text and sidecar. Visible changes round forward to the next 30 fps frame. The sidecar preserves millisecond timestamps.
- The job is capped at 30 minutes, 96 tracks, 48 scenes, 1 GiB total input, 768 MiB encoded video, and a ten-minute deadline. An over-limit job requires recovery review. Provision scratch for inputs, outputs, and the worker's configured concurrency.

## Diagnose a failure

- `authority_denied` or `manifest_mismatch` requires a fresh authority check before any retry. Quarantine or deletion takes precedence. A changed source requires a newly validated attempt.
- `size_mismatch`, `checksum_mismatch`, `unsupported_input`, or `invalid_captions` requires reconciling the approved immutable inputs. Preserve the failure code and attempt reference in operational records.
- `tool_unavailable`, `scratch_unavailable`, `render_failed`, or `timeout` requires checking binary capabilities, scratch capacity, and job limits using synthetic input. `cleanup_failed` and `staging_cleanup_failed` require reconciliation before closing the corresponding recovery work.
- `staged` means the two temporary private objects have a trusted render receipt. The verifier still needs to read the exact versions, verify bytes and media, and provide independent evidence to the publication step.

Run the local synthetic fixture with `corepack pnpm --filter @storytime/worker exec vitest run src/jobs/chapterRender.test.ts`. Set `STORYTIME_TEST_FONT` if no listed platform font is installed. The tests use real decoded pixels and audio, inspect muxed streams, pass the staging receipt to the replay verifier, and exercise cancellation and cleanup without network storage.
