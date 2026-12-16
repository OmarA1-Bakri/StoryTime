# Child-mode session recovery

Committed nearby handoff restricts the verified Clerk session that claimed the call. The lock is written in the same Convex transaction as the handoff. An adult signed in through a separate verified session can still use their authorized controls.

## Recover an interrupted handoff

Persist the pending call ID and handoff request ID before transmission. If the outcome is ambiguous or the app restarts with a pending request, keep adult controls closed and call `childMode:reconcileHandoff` with those exact IDs. A committed lock returns child mode. An adult result means the pending request can no longer commit. Clear the local pending marker after processing that result for the current session.

If reconciliation is unavailable, keep the pending marker and retry from the same verified session. A regular state read may race a handoff already in flight. During ordinary handoff submission, wait for the outcome before running reconciliation.

## Stop and return to adult controls

- Use the chapter stop control during active recording. When capture has yet to start, `childMode:stop` can request shutdown directly from the locked session.
- Wait for `childMode:state` to report `canReturn: true`. This requires evidence of terminal transport teardown and, where recording started, verified recording stop. A successful stop request acknowledges the request.
- Verify the adult again and submit the operation-specific proof for the current lock ID, revision and return request ID. The server checks that the verified first factor followed handoff. Query the current mode after an ambiguous return response.
- If shutdown evidence is missing, use the existing chapter shutdown recovery process. Preserve the session lock while verifying teardown. The family can still use independent authorized adult sessions for consent withdrawal and deletion.

The lock retains opaque identifiers, session hash and lifecycle timestamps. Keep session claims, auth proofs and private content out of support tickets and logs.

## Check existing handoffs before rollout

Use the target Convex deployment's read-only data view. Check for committed `recordingHandoffs` whose `callSessions` row is open or in `HANDOFF_CONFIRMED`, `ACTIVE`, `RECONNECTING`, or `ENDING`. For each, confirm there is exactly one unreleased `childModeLocks` row for the same call, nearby adult and supervisor device. During the initial rollout, the lock table may be absent and existing handoffs can predate lock creation.

Hold the rollout if an in-progress handoff lacks a matching lock or its disposition is uncertain. Use the normal chapter shutdown workflow for legacy calls and verify terminal transport teardown and any required recording stop, then repeat the read-only check.
