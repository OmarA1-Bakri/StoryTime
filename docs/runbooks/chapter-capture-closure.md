# Synthetic chapter capture closure

This procedure applies to generated media in StoryTime development and test. LiveKit, R2, and other live providers require independent provider closure receipts.

## Configure the synthetic producer

Manually create two private local directories outside the checkout. Set `CHAPTER_CAPTURE_SOURCE_ROOT` to the spool and `CHAPTER_CAPTURE_PRODUCER_STATE_ROOT` to the trusted state directory. Use canonical absolute paths with neither directory inside the other, and keep both on persistent storage across process restarts. Restrict writes to the trusted producer and purge worker. The importer reads from the spool. Keep the producer and purge worker paired to the same physical directories for the lifetime of the spool.

Set `APP_ENV` and `NODE_ENV` to the matching sandbox mode (`development` or `test`). Use `dev` in development metadata and `test` in test metadata. Explicitly opt in with `STORYTIME_SYNTHETIC_CAPTURE_PRODUCER=1` in the producer process. From the repository root with Node 22 and Corepack pnpm 9.15.9, run the CLI after preparing [the stopped candidate and independent recorder evidence](chapter-capture-import.md#prepare-the-producer-inputs). Replace the two input paths with the private files for this synthetic track.

```powershell
$env:STORYTIME_SYNTHETIC_CAPTURE_PRODUCER = '1'
corepack pnpm --filter @storytime/worker exec tsx src/syntheticCapture.ts "C:\synthetic\candidate-and-evidence.json" "C:\synthetic\track.ogg"
```

The CLI validates both input files before claiming the environment and egress ID. It publishes `<basename>.body` and `<basename>.json`, closes its writers, and seals finality in the trusted state directory. Exit `0` and `synthetic_capture_published` confirm sealed spool publication. The [import and retention worker](chapter-retention-loop.md) separately admits the private object and verifies it by probing and decoding it. The [purge worker](chapter-purge-worker.md) records physical spool closure only after authorized reconciliation. The producer command provisions no rooms, tracks, worker lanes, or storage roots.

The CLI returns exit `1` and `synthetic_capture_failed` on failure, including absent opt-in. Use this fixed code when reporting failures. Keep input contents, keys, paths, and raw errors private. Give each new registered capture a new egress ID. Preserve the permanent spool claims and trusted state until retirement. A claim blocks a second writer even after successful purge or a producer state configuration change.

## Verify closure and recover

When quarantine starts before capture import records the SHA-256, the worker can inspect the exact capture with `LocalChapterCaptureClosure.inspectExact`. Supply the environment, family, chapter, recording, segment, egress, object key, byte length, and any known SHA-256. Use `null` for an unknown digest. The adapter returns `provider_final` with the verified digest only after checking the producer seal and matching both spool files, or after verifying the same seal and an existing authorized purge intent when a file is missing. Any remaining spool file must still match the seal. Missing, conflicting, unsealed, or cancelled inspections return `provider_pending`.

The inspection reads the configured sandbox paths and returns only status and, when verified, the digest. A final receipt can inform a later exact closure request, which still requires fresh authorization. Playback, retention, and credit decisions remain under their own server controls. Repeating the inspection leaves the spool and producer state intact.

Inventory supplies the exact environment, family, chapter, recording, segment, egress, key, SHA-256, and size from the durable capture manifest. The purge worker verifies the independent producer seal and checks the source and manifest on disk against their sealed identities and digests. It gets fresh target authorization before creating its purge intent, removing each file, and reporting success. The trusted state stores the seal and an empty intent directory named for its digest. A retry can reconstruct success after a process interruption or lost acknowledgement using these records and the verified absence of both paths.

Keep unknown or mismatched targets pending for review. An unsealed legacy spool or a producer interrupted before sealing stays pending. Missing files without an existing authorized intent also stay pending. After a failure or lost reply, use the authorized closure inspection against the original roots to check for a seal. If validation failed before a claim was created, correct the input and retry the same registered candidate. If the claim exists and the seal is missing, preserve the claim, files, and state and escalate the incomplete fixture. Keep any new capture on a fresh, manually registered egress ID in the disposable sandbox. Leave the original target and its evidence in reconciliation.

The directories assume all writers use the producer protocol and OS permissions exclude untrusted writes. Closure verifies local file removal and fences future producer writes. Import authorization and file-handle teardown are handled by the import and purge workflows. This contract has synthetic process-restart coverage. Machine power loss, other copies, and live provider deletion require separate evidence.
