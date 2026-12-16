# Private replay storage for synthetic worker runs

Use `LocalPrivateReplayStorage` with an explicit absolute path to a dedicated, access-restricted local directory on a filesystem that supports hard links. Use synthetic data. Keep the root outside the checkout, public asset trees, shared volumes, backup jobs, and log collection. Provision the directory and restrict its ACL to trusted worker and gateway identities. When set, `APP_ENV` and `NODE_ENV` must each be `development` or `test`. Production requires a separately verified private object-store implementation.

## Provision the illustration store

Use Node 22.23.1 and Corepack pnpm 9.15.9. Start with a new, dedicated sandbox
root and stop its workers while provisioning. Run this PowerShell example from
the repository root after setting `$env:STORYTIME_REPLAY_ROOT` to the absolute
path of that access-restricted root. The helper creates the marker explicitly
and returns the same ID when repeated against the same intact root.

```powershell
$env:APP_ENV = 'test'
$env:NODE_ENV = 'test'
$storeId = @'
import { provisionLocalIllustrationStore } from './src/providers/storage/LocalIllustrationIdentity.ts';

process.stdout.write(await provisionLocalIllustrationStore(process.env.STORYTIME_REPLAY_ROOT));
'@ | corepack pnpm --filter @storytime/worker exec node --import tsx --input-type=module -
if ($LASTEXITCODE -ne 0) { throw 'Synthetic illustration store provisioning failed' }
$env:STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE = $storeId
```

Set `STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE` to that same value in the
synthetic Convex service. Set both environment selectors to the same
`development` or `test` value across the worker and its sandbox. The turn,
composition and purge workers use the same `STORYTIME_REPLAY_ROOT` and expected
store ID. If using the synthetic web gateway, point its `STORYTIME_REPLAY_ROOT`
at the same private directory. Keep those settings server-side.

The `.storytime-illustration-store-v1` marker binds the store ID to both the
physical directory and the marker file. A copied or recreated marker cannot
stand in for the original. On `PRIVATE_ILLUSTRATION_STORE_IDENTITY_UNAVAILABLE`,
check the pinned Node patch, filesystem and ACLs, configured ID, and original
directory. Restore the original configuration and physical root before retrying.
Startup only verifies the marker. Keep provisioning for new, empty sandboxes.
If the original identity cannot be recovered, leave the affected work pending
for reconciliation. Avoid replacing a missing marker or adopting a replacement
ID to get an existing claim through.

## Writing and reading

- Record the intended destination key in the composition job before writing. Use opaque keys and allocate a fresh destination key after a purged attempt.
- Supply the expected length and SHA-256 with a readable source. The default maximum object size is 4 GiB. The adapter streams and verifies the input, flushes the candidate, and publishes a single create-only pointer on the same volume. A validated duplicate returns the existing version. A different body or a previously purged key returns `PRIVATE_REPLAY_KEY_CONFLICT`.
- On restart, resolve the registered key with `head`. A complete equivalent upload is recoverable by its exact version. A partial upload has no published pointer. Each new candidate is registered under the hashed key before it opens its body. The registration contains its random version, writer PID, expected length and digest. Bind the returned version, byte length and digest to the verification receipt and reverify the final object before publication.
- After authorizing each playback request, use `readPinned` with the exact persisted reference and serve the resulting stream through the gateway. Close or abort the stream when the request ends. The storage port carries neither HTTP content types nor playback authority.

## Cleanup and recovery

- For a registered orphan, call `deleteExact` with its exact key, version, length and digest. Supply a fresh server-side decision scoped to that reference. The cleanup decision must fence publication of that version until deletion is reconciled. If authority is denied or unavailable, retain the object and retry through the composition queue.
- Use `fenceMissing` to reserve an absent key with fresh authority. Its result confirms the reservation. Use `purgeKey` to reconcile a deletion target with its exact key, expected length and digest, and pinned version when known. The purge callback receives the visible exact version or the registered target version if the body is already absent. The caller supplies server-side authorization fresh to the claim and retries with a fresh claim when needed.
- Treat only `deleted` and `absent` as storage receipts. Both require an immutable fence and accounting for unpublished candidates under that one key. A writer that wins the pointer race, an active candidate, an ambiguous owner, an older unregistered candidate, or an unexpected entry keeps the target pending. A conflicting published reference stays intact. A denied claim leaves the target for an authorized retry.
- A killed process can leave a partial body after the visible body has been removed. `purgeKey` removes a matching unpublished candidate only when the owner PID is confirmed absent on the local host. PID reuse or an inaccessible owner keeps cleanup pending. The immutable pointer or tombstone remains to fence future writes. The gateway denies future requests when the server quarantines a replay. An already-open stream may have delivered bytes.
- Stop older writers before using this purge procedure on a shared sandbox root. This adapter reads legacy UUID-only pointers. For legacy or ambiguous candidates, stop all users of that root and reconcile the exact entries against sandbox job state before authorized offline removal. Preserve unknown files, other key directories and unmatched versions. Suspend cleanup for a key if its pointer is malformed or unreadable, then retry purge with current authority after reconciliation.
- Record only stable failure categories and content-free operational counts. Keep paths, object keys, digests, contents and raw filesystem errors out of operational logs.

This sandbox uses a trusted local filesystem and one host and PID namespace per root. Pointer installation is create-only across processes. Promotion and cleanup are serialized across instances in one process. For a multiprocess sandbox, the control plane reserves cleanup authority before calling the adapter. Process-restart tests exercise interrupted writes. Filesystem power-loss durability and production-provider behavior require separate verification.
