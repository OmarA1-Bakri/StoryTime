# Sandbox submitted-turn source

`createHostedSubmittedTurnSource` implements the worker side of this contract. Its configured HTTPS endpoint and producer public key are specific to a development or test environment. The endpoint authenticates the worker with a dedicated bearer credential. The worker sends a `POST` with `Content-Type: application/json` and a body containing `version: 1`, a freshly generated UUID `requestId`, and the complete Convex lease `seal`.

The producer needs a trusted mapping from actual sample zero of the published chapter microphone to the same recording origin Convex uses for the sealed offsets. The producer must bind that observation to the environment, call, chapter, recording, segment, speaker, participant SID and track SID. It must establish complete, continuous PCM coverage through the requested end sample. A reconnect, republish or discontinuity requires a separate mapping. Where it cannot prove the origin, continuity, identity or current scope, it returns no audio. Packet arrival, egress start and stop, and fixture timestamps cannot supply this mapping for a microphone.

The endpoint returns HTTP 200 with `Content-Type: audio/wav`, no content encoding and no redirects only for a proven interval. It sends a canonical 44-byte RIFF/WAVE header followed by signed 16-bit little-endian mono PCM for exactly the half-open interval `[startSample, endSample)`. These indices refer to the authenticated source and use its original sample rate. If a seal boundary falls between samples, the endpoint returns no audio. No full track, lobby audio, origin URL or other media is returned. Responses containing audio use `Cache-Control: no-store`.

The `x-storytime-turn-proof` header is the unpadded base64url encoding of a UTF-8 JSON object with these fields.

| Field                      | Value                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `version`                  | `1`                                                                                       |
| `requestId`                | UUID from this request                                                                    |
| `seal`                     | Entire strict lease seal from this request, verified against the observed source binding  |
| `source`                   | `microphone`                                                                              |
| `clock.timeline`           | `recording-relative`                                                                      |
| `clock.continuity`         | `exact_contiguous`                                                                        |
| `clock.firstSampleAtNs`    | Exact integer nanosecond offset of actual source sample zero from the recording origin    |
| `clock.sourceSampleCount`  | Total contiguous source samples observed through clipping, starting at source sample zero |
| `clock.sampleRate`         | Integer source sample rate from 8,000 to 48,000 Hz                                        |
| `startSample`, `endSample` | Exact zero-based source sample boundaries                                                 |
| `sha256`                   | Lowercase SHA-256 hex digest of the complete returned WAV                                 |

`x-storytime-turn-signature` carries the unpadded base64url Ed25519 signature of the ASCII string `storytime:submitted-turn-source:v1`, a newline, and the exact `x-storytime-turn-proof` header value. Signing authority belongs to the component that verifies the microphone observation and clips the matching PCM. Both clock boundaries satisfy `(sealOffsetMs * 1_000_000 - firstSampleAtNs) * sampleRate = sourceSampleIndex * 1_000_000_000`. The worker rechecks this identity, the signed WAV size, format and digest, and the current lease authority before returning bytes.

The repository's synthetic clock fixtures prove consumer behavior. Hosted microphone processing requires an authenticated live producer that can bind PCM sample zero to the Convex recording origin. The current LiveKit egress lifecycle and raw-track metadata do not establish that binding.
