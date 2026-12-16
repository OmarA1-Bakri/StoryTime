# Interrupted child-mode room preparation

Use the [chapter room runbook](chapter-room.md) for the synthetic service configuration and provider binding contract. The child-mode session stays locked until the terminal evidence check accepts teardown and the supervising adult re-verifies.

## Bound room

- An invalid verify response or exhausted verify retries move a retained exact binding to the separate, leased discard queue. Cleanup rechecks the call, chapter and completed lobby closure. The adapter checks the exact SID, empty participant list and absence of active egress before calling LiveKit's name-addressed deletion.
- An accepted discard response must match the requested operation, chapter room name and SID. The current cleanup lease must still hold. A stale response, a new conflicting binding or unavailability leaves teardown unconfirmed.
- A verify conflict can be followed by a successful discard and a permitted retry of preparation. The job retains the removed SID and its confirmation until claiming the next prepare lease. If the call closes first, the job preserves that confirmation as terminal evidence. The new prepare lease invalidates the old confirmation before any provider request.
- An older dead-lettered verify with a retained safe binding can use the internal `chapterProvision:retryRoomCleanup` with its exact intent ID and `expectedAttempt: 0`. For a failed cleanup use its current cleanup attempt. This schedules one discard attempt after the existing cleanup delay.

## Unknown or delayed creation

If a prepare request can still arrive or complete after the attempt expires, an empty room listing cannot establish teardown. A later SID alone cannot resolve that earlier request. Keep the pre-capture lock in place. The existing provider contract supports prepare, verify by SID and discard by SID. The prepare operation can create a room.

Recovery requires the service adapter to fence the exact preparation intent and its dispatched attempts durably, with provider-confirmed completion or cancellation of any in-flight create. It must then report either confirmed absence with no possible late create, or an exact matching binding and SID for guarded discard. The evidence must be bound to the environment, call, chapter, handoff revision and preparation attempt. The fence must also keep a replacement from taking the room name between the SID check and deletion. The current route cannot supply that evidence. A successful retry during an open call can still follow the existing live provisioning path. Proving the absence of delayed creates through completed or recorded shutdown requires the same adapter fence.
