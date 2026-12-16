# Hosted preview replay reader

`worker.ts` is a Cloudflare Worker entry point with read operations for published objects under `replays/test/`. Configure a dedicated private synthetic beta bucket as the `REPLAY_BUCKET` binding, set `APP_ENV=test`, and enable the Workers `nodejs_compat` compatibility flag. The handler only calls HEAD and conditional, bounded GET on that binding. Keep bucket public access disabled and isolate the Worker and bucket from production.

Set the same independently generated 64-character lowercase hex secret as `STORYTIME_REPLAY_READER_KEY` in the Worker and the Vercel preview server. Use a different secret for `REPLAY_GATEWAY_KEY`. Keep both server-side. Set `STORYTIME_REPLAY_READER_URL` to the HTTPS Worker origin. The reader only accepts authenticated HEAD and GET at `/v1/read`. The app constructs the object request after Convex authorization and never forwards its service headers to callers.

Enable the web path with `STORYTIME_HOSTED_REPLAY=isolated-preview`, `APP_ENV=test`, and `STORYTIME_REPLAY_ADULT_SUBJECTS` set to a comma-separated set of dedicated adult Clerk user IDs. Use a Clerk test instance, include the HTTPS StoryTime origin in `STORYTIME_WEB_ORIGINS`, and point `NEXT_PUBLIC_CONVEX_URL` and `CONVEX_SITE_URL` at the same isolated HTTPS Convex deployment. Convex still decides whether the current adult, chapter, device and playback grant can access the resource.

Configure the same Clerk issuer and tester accounts in the Convex deployment's `STORYTIME_ADULT_BETA_COHORT`. The Convex cohort uses internal adult IDs and binds the eligible family and synthetic profile. The web allowlist uses the corresponding Clerk subjects.

The reader uses the R2 native generation and SHA-256 plus the exact object size and conditional range. The published object needs a native SHA-256 supplied at write time. Verify Worker and bucket configuration against the actual isolated preview before using this path for hosted acceptance.
