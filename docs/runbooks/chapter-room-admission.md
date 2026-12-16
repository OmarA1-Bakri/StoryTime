# Chapter room creation admission

This workflow runs in the development and test environments. Convex sends one prepare request with
the provision intent, lease attempt, room generation, and complete server-derived room binding.
The Web adapter authenticates to the configured Convex site with the dedicated chapter-room secret.
Its admission mutation rechecks the exact lease and current media authority before recording a
single admitted request. The adapter settles the exact provider SID in Convex before returning
success. Verification and discard continue to use the exact room name and SID.

## Reconciliation

- A fenced attempt that never received admission cannot create the provider room. A new authorized
  attempt, where allowed, uses a different generation and room name.
- An admitted attempt with a lost response or an expired lease remains unresolved. Keep the child
  session locked. Leave the provision in its terminal uncertain state while investigating the
  original provider operation. Empty room listings and elapsed time provide no settlement evidence.
- A late exact settlement records the room for guarded discard. It cannot open chapter authority.
  Observe the existing exact-SID cleanup until it records confirmed absence. Successful cleanup
  still requires the regular authenticated adult-return flow.
- Older provision rows without durable admission may represent a request still in flight. Preserve
  uncertainty when their retained evidence cannot establish that every prepare operation was
  accounted for.

Use the exact intent and attempt when diagnosing a failure. Keep family information, credentials,
provider responses, and media out of logs and tickets. Chapter erasure follows its existing
workflow. If erasure removes the evidence needed for adult return, the session remains locked.
