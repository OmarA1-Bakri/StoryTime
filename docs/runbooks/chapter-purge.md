# Reconcile quarantined chapters

This runbook applies to synthetic chapter deletion in `development` and `test`. The
[retention loop runbook](chapter-retention-loop.md) covers worker configuration. The
[privacy specification](../security-privacy.md#15-deletion-and-export) defines the wider deletion contract.

1. Confirm the exact chapter is quarantined. Its deletion request and chapter version must already
   exist before any purge worker can claim an operation. Vault access and subsequent media requests
   must be denied. Use a separate chapter in the same profile to verify its replay stays accessible.
2. Follow the deletion request through **purging**, **partial**, or **completed**. The worker
   inventories the bounds, historical retention jobs, capture reservations, composition writes and
   attempts, replay publications, and raw segment observations in indexed pages. Local storage
   targets carry the immutable version when known, plus expected length and checksum. An unpinned
   write can be matched to its exact installed version or fenced if absent. The worker gets fresh
   target authorization within the storage action. An exact version still referenced by a sibling
   chapter outside quarantine is preserved.
3. Inspect the request and redacted target states if progress stalls. An interrupted lease is
   reclaimed once it expires. A target has a one-minute lease and a five-minute absolute attempt
   deadline. Retryable outcomes back off between attempts, with an eight-attempt limit. Repeating
   the same acknowledged outcome uses the existing receipt. Keep owner identifiers, file locators,
   provider metadata, and content out of support logs and issue trackers.
4. Resolve holds using authoritative evidence. A missing or ambiguous egress locator remains
   partial. Local object removal and synthetic spool closure have separate receipts. Configure the
   [paired synthetic producer and spool closure](chapter-capture-closure.md) to close a known
   source. An exact stopped recording segment can be checked for producer finality after quarantine,
   including when capture import never reserved a write. A read-only check backs off for up to 64
   seconds between checks while evidence is pending. Verified finality enables one bounded closure
   budget, including for captures that exhausted their old retry budget. Closure uses a fresh lease
   and repeats ownership checks. Pending room or recording shutdown needs its own provider
   confirmation. A write or ownership conflict remains partial for authorized investigation.
   Preserve unmatched files, sibling versions, and pending evidence. Closure failure after verified
   finality requires operator review.
5. Confirm completion only after local and applicable source receipts settle, the call and
   recording authorities close, and a final transaction verifies that the indexed active chapter
   content is absent. Expect a deleted chapter tombstone, the request/result audit, content-free
   billing entries, and redacted target receipts. Repeat the reconciliation and confirm it
   produces the same result and no new deletion event.

Production processor deletion, profile and account scopes, and backup restore evidence are outside
this runbook. A synthetic or legacy upstream copy without verifiable producer closure continues to
hold its chapter in **partial**.
