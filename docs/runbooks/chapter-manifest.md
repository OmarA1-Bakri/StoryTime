# Deterministic chapter manifest

ST-508 defines the worker input to replay composition for synthetic dev and test chapters. Use the canonical [composition contract](../architecture.md#101-manifest) and [recording and composition acceptance scenarios](../acceptance-test-plan.md).

## Build and validate

1. Assemble a current server-authorized projection of the retained chapter and stopped recording. Use the committed recording boundary in UTC epoch milliseconds, a reserved attempt ID and manifest version, and the closed ledger sequence from authoritative state. Deletion or quarantine denies both build and validation.
2. Read the entire recording segment inventory, including reconnect replacements. Match successful verification receipts to the current immutable object version and generation and to independently recorded byte length and SHA-256. Hold the attempt if any segment is unresolved. An egress stop with a null object key still needs reconciliation.
3. Supply the chapter setup/turn ledger and private, verified, safety-approved scene and WebVTT objects bound to their publication event. Use recording-relative caption placement and an approved speaker role. The render spec uses a 720p H.264/AAC MP4 with visible captions and a WebVTT sidecar.
4. Build with `buildChapterManifest`. Persist the result in private storage under the reserved attempt. The digest is SHA-256 of UTF-8 JSON with lexicographically sorted object keys and ordered arrays, excluding the digest field. Retrying the same attempt with the same facts yields the same output keys and digest. A new attempt or manifest version gets distinct output keys.
5. Before using a persisted JSON manifest, call `validateChapterManifest` against the current authoritative projection. Recheck retention and job authority at the execution and publication boundaries. A digest is an integrity check, and authority always comes from the server.

All four logical streams must have verified coverage. The manifest records leading, reconnect, and trailing gaps as half-open recording-relative intervals. Overlapping segments are ambiguous and require investigation. A missing logical stream requires an explicit degraded replay policy before the worker can proceed.

## Ledger closure

Keep all events from each baton mutation together in ledger order. Publication precedes the pass to the other participant and the opening of that participant's next turn. An interrupted capture or submitted turn ends with cancellation and a lock. A reconnect can open a fresh turn for the same holder or enter a checkpoint. If the recording stops while the baton is already locked, the authoritative stopped recording and sealed sequence can end at that interruption or expiry lock.

The checkpoint is shown to the remote adult after any current turn is cancelled. Continuing reopens the prior holder's baton or immediately shows another checkpoint if the extension has already elapsed. Pause, end, and hard end precede the closing lock. Only a reviewed ending scene with no submitted turn can follow that lock, as the final event of the same mutation. For ordinary stop, the lock can reference the turn already cancelled at the checkpoint.

## Recovery

| Code                  | Check                                                                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chapter_unavailable` | Verify the current retained chapter, stopped boundary, and reserved attempt. Quarantined chapters follow deletion.                                                                           |
| `segment_conflict`    | Reconcile the authoritative inventory and verification receipts. Check immutable versions, generations, byte lengths, checksums, duplicate outputs, and timing against the stopped boundary. |
| `ledger_conflict`     | Check the closed sequence, chapter/setup scope, timestamps, mutation versions, current turn and holder, checkpoint decisions, and closure order.                                             |
| `asset_conflict`      | Check that each publication has matching private, approved image and caption versions with valid display intervals.                                                                          |

Log only the normalized result code and operational counters. Keep the manifest in the worker's private trust boundary. It contains private object references and must stay out of client responses, logs, and test reports. The manifest builder performs no media I/O. Queue persistence, FFmpeg rendering, output verification, and replay publication are downstream responsibilities.
