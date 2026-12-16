# Synthetic chapter turns

The turn endpoints require `APP_ENV=development` or `APP_ENV=test` and a matching synthetic call. A locked setup, current adult and device authority, the signed participant connections, current consent and recording acceptance, an owned credit hold, no active deletion, and four confirmed streams are required. The recording and stop/help endpoints remain the source for recording and shutdown state.

## Turn timing and processing

- Setup opens the first turn for the remote adult. Start binds the holder’s current microphone segment and records the server time against `chapterRecordings.startedAt`. Pass cancels the unused turn and opens one for the other participant.
- Submit seals one nonempty interval from that same microphone segment before the 60-second capture deadline and the current chapter boundary. Segment replacement, signed connection changes, and recording authority changes invalidate the capture. Cancel and capture expiry send no work to a processor.
- Processing stores a bounded scheduled job. A claim holds a four-second lease. Work can be retried and a separate deadline mutation selects the reviewed fallback once the job reaches 12 seconds, if the original submission still has authority. These times govern the server’s decisions when a mutation runs. Convex scheduler delays can delay delivery.
- Each successful publication records one reviewed sample scene and passes the baton in the same transaction. The sample uses approved option IDs and a scene sequence. It uses no replay audio, transcription, network provider, or child-generated input.

## Recovery

- If a connection or stream is lost, recording reconciliation cancels the interrupted turn and its job and locks the baton. Once both signed connections and all four streams are confirmed again, the server opens a new turn for the same holder. The new capture uses the current microphone segment and SIDs.
- The first adult checkpoint is 15 minutes after recording start. Each continuation extends the previous decision boundary by five minutes, up to the fixed 30-minute hard end. Waiting at a checkpoint consumes the remaining chapter time. An interrupted capture or submitted job is cancelled and the latest scene is retained. The remote adult owns the choice regardless of who held the baton. Continuing opens a new turn for that holder.
- Turn responses include fresh server time. Clients can calculate remaining time from the difference between the absolute deadline and that server time, anchored to elapsed time from the request. A delayed timer does not allow submissions or publication past the boundary.
- Pause and end return a locked turn with the current scene. Create an ending publishes one reviewed closing scene from the locked seed and returns that scene with the locked turn. The recording then follows the same stop and finalization path as a manual stop. The locked result confirms closure; replay availability comes from verified composition.
- The recording-start transaction schedules the hard end even if setup never locks. Periodic reconciliation processes overdue recordings, batons and jobs. A job that cannot select a reviewed fallback is recorded as `dead_letter`, and a new turn can open while the chapter has authority.
- Diagnose recovery using opaque resource IDs, lifecycle states, sequence/version numbers, and timestamps. Keep private segment metadata and sample captions out of operational logs and test reports. The server-sealed interval is recording-relative metadata. Accurate private audio extraction still requires independent sample-zero and continuity evidence and fresh authorization.
