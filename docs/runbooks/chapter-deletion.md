# Chapter deletion quarantine

An owner or assigned guardian can submit `chapterDeletion:requestChapterDeletion` for an exact chapter in development or test. The adult's current Clerk session, trusted device and family membership must authorize the operation. The short-lived proof binds the chapter and request identifier to that session and the deletion command.

The transaction consumes the proof, inserts one indexed `chapterDeletionRequests` record, increments the chapter version into `DELETING` and records a content-free audit. When capture is active, the canonical recording stop fences turns and initiates segment stop, permission revocation and room teardown before quarantine commits. A call already ending has its existing teardown path. An ambiguous live call or recording binding returns `chapter_deletion_call_unavailable` and leaves the transaction unchanged.

The next grant or gateway range or captions authorization denies access to the chapter as soon as quarantine commits. A range already delivered cannot be recalled. Composition and retention recheck the chapter version and deletion authority before publishing. A separate profile or account hold can deny access to multiple chapters.

## Status and recovery

- Retry an uncertain response with the original chapter and request identifier. An authorized repeat from the original adult returns the committed status after the proof expires and creates no second request or audit.
- Read `chapterDeletion:getChapterDeletionStatus` for `quarantined`, `purging`, `partial` or `completed`. The response includes the last update time. An authorized guardian or owner can read status after the chapter and call records are removed while the family and profile authority remain active.
- Restore processing after a worker interruption by resuming the durable deletion queue. A partial result keeps access quarantined. Establish provider closure and reconcile missing or uncertain storage versions before reporting completion.
- Review unresolved credit reservations through the existing ledger reconciliation process. The [credit state machine](../state-machines.md#12-entitlement-credit) consumes a credit for a valid retained chapter and releases a reservation for a no-work cancellation. A deletion admitted after meaningful capture but before the chapter reaches `STOPPED` can leave a reservation pending. Preserve the content-free ledger entry for reconciliation. Quarantine does not grant, refund or consume credits.
- Keep proofs, storage keys, raw provider diagnostics, family media and transcripts out of support tickets and logs. Record only the safe status and an opaque request correlation identifier.
