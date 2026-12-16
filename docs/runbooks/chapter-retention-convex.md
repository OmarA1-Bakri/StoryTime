# Verify private chapter segment retention

This internal Convex path supports synthetic StoryTime development and test recordings. The recording transport reports when egress stops. Separate evidence establishes the immutable private object, its expected media properties, and where its first sample belongs on the recording timeline.

## Admit and verify

- A trusted internal caller supplies schema-version 1 metadata to `chapterRetention:admit`. Bind the original stopped segment, historical participant and track SID, egress ID, segment generation, transport attempt, authority revision, private object key and exact immutable object version. Supply trusted first-sample time, expected stream kind, codec, container, timebase, duration and tolerance, byte size, and SHA-256. Derive the offset from the persisted recording start and trusted first-sample time.
- A synthetic worker polls `chapterRetention:listReady` and claims by ID. The returned job has an environment, opaque job ID, lease ID and attempt. Renew the soft deadline within 60 seconds using `heartbeat`. The worker's fence keeps its fixed 11-minute attempt deadline across heartbeats. A scheduled recovery checks the authoritative deadlines and applies bounded retry.
- Bind `loadLease` and `commit` to the worker's internal Convex ports. Read the exact private immutable version through server-side storage ports. Keep the expected digest, size, and media evidence independent of the worker's verification output. Report retryable worker or timeout failures through `fail`, and report permanent verification errors as `verification_failed`.
- Successful commits schedule `chapterFinalization:reconcile`. The finalizer can read verified inputs only while retention authority holds and the verified receipt set matches all four logical streams and their entire historical inventory.

## Investigate a hold

- Missing keys, versions, trusted timing, or expected facts require fresh independent evidence. A stopped egress notification alone establishes only the transport state.
- Changed inventory or transport attempt makes older leases stale. Re-admit against current persisted evidence. Conflicting attestations for the same inventory are held for investigation.
- Expiry or a retryable failure leaves backoff of one second after the first attempt and two seconds after the second. The third failed attempt or a permanent verification failure leaves a dead letter. Inspect only content-free counts and normalized statuses. Resolve a dead letter through a reviewed recovery path with versioned evidence.
- Consent, device or family access loss and deletion quarantine block receipt commits and reads. A later stage owns external data purging. Keep the finalization hold while any required proof is missing.

The checked-in adapter exercise uses locally generated FFmpeg bytes and handler-backed ports. Trusted immutable-object metadata intake from a provider and the private storage worker bridge still require integration before live data can use this path.
