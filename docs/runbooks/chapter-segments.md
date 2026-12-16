# Private chapter segment recovery

The segment processor runs in development and test. It relies on the verified LiveKit webhook ingress and the authenticated [chapter media route](chapter-media.md). Configure `APP_ENV`, `STORYTIME_WEB_ORIGIN` and the dedicated `STORYTIME_CHAPTER_MEDIA_SECRET` on the Convex side with the matching sandbox configuration on the web side.

The four streams are remote camera, remote microphone, child camera and child microphone. A signed track event must match the recorded room name and SID and the expected publishing identity and participant SID. Each accepted track intent snapshots that binding before scheduling. An unpublished track can cancel an intent or request a stop. A replacement waits for its predecessor to finish cleanup. Active status requires fresh authenticated provider evidence on the current binding for each stream.

An expired lease after start dispatch can only reconcile. Provider listing absence leaves the start unresolved. A signed egress event can wake reconciliation and cannot supply provider phase, object details or stop confirmation. The service distinguishes terminal provider evidence from storage and decode verification. Only the private key and allowlisted metadata reach the segment record. The records contain no signed URLs.

The recovery cron requeues due or expired leases. After bounded failures, unresolved work remains open with a dead-letter timestamp. A late matching egress event can reopen one cleanup window. If uncertainty remains, investigate the exact bound room and egress in the sandbox, retain the lifecycle evidence, and use the authorized chapter shutdown procedure to contain any live recording. Keep keys and provider payloads out of incident logs. Never replay the start as a manual recovery step.

Provider stop or failure ends transport. If file metadata is missing, bounded observation can fill it without reopening transport. Storage presence, integrity, retention and replay readiness still require separate evidence.
