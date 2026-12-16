# Chapter Vault and replay access

The Vault uses the authoritative saved chapter and replay publication records in the development
and test environments. Owner listing is indexed by family and creation time. Guardians use their
assigned profile scopes. A page can be empty and still have a continuation cursor while entries
outside the visible lifecycle are skipped.

- `vault:view` controls discovery, list, and detail. `replays:view` independently controls playback,
  including for approved adults with an explicit profile replay grant.
- A chapter in `READY` needs exactly one matching committed publication at the current chapter
  version. If that join fails, the Vault shows recoverable failure. Client responses carry only
  chapter and profile IDs, timestamps, status, duration, caption count, byte count, and eligibility.
- Owner storage counts the video and caption bytes of retained, verified publication references in
  the family and environment. It includes references held during quarantine. The query returns
  unknown usage above 250 publications or for an inconsistent publication set. Quota limits and
  total physical storage need a reconciled ledger.

## Playback request path

1. The public application gateway authenticates the adult and requests
   `chapterVault:issuePlaybackGrant` using their verified Convex JWT. Convex resolves the trusted
   device from the issuer-scoped Clerk session and checks family, profile, consent, and deletion.
   A device in a committed, open child handoff is denied adult Vault and playback access.
2. The grant binds the current adult membership, trusted device, platform audience, environment,
   chapter generation, and committed publication. It expires in five minutes. Concurrent requests
   reuse an eligible grant. Inside the final 30 seconds, issuance creates a fresh grant and the old
   grant remains usable only with current authority until its original expiry.
3. On each video range, caption, or metadata request, the gateway posts the grant ID, chapter ID and
   requested media kind to `/internal/chapter-vault/authorize-playback`. The Convex site accepts
   the gateway key in `x-storytime-replay-gateway-key` and the current adult Convex JWT in
   `Authorization`. Use the dedicated server-only `REPLAY_GATEWAY_KEY` configuration in both
   services. Convex rechecks current authority in a fresh transaction, then returns the exact object
   key, version, byte length, and checksum to the gateway over a private, no-store response.
4. The gateway reads only the authorized object version. Reauthorization happens before the next
   request. Media already delivered to the device or OS buffer cannot be recalled.

## Failure handling

- For a denied grant or lookup, inspect content-free signals for device/session mismatch, expired
  grant, membership or assignment loss, consent change, or a chapter/profile/family/account
  quarantine. A pending or failed purge remains quarantined. Treat a denied lookup uniformly in
  client responses.
- For an unavailable gateway, check its server-only key configuration, the Convex HTTP route
  registration, environment, and private storage adapter health. Avoid logging credentials,
  internal paths, playback IDs, or media references. Grant expiration is enforced at lookup even
  when its scheduled metadata cleanup has yet to run.
- Investigate stale or duplicate publication references with the composition worker and deletion
  ledger before repairing metadata. Keep access quarantined while verification or purge is pending.

Synthetic Convex boundary coverage lives in `apps/web/tests/chapter-vault.test.ts`. Integrated
gateway streaming, physical-device playback, child replay, quota reconciliation, and production
storage/deletion evidence are separate release checks.
