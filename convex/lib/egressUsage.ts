import type { EgressUsage } from "@storytime/validators";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { validEgressRuntime } from "./chapterSegmentTables";

type Recording = Doc<"chapterRecordings">;
type Segment = Doc<"chapterSegments">;
type EgressEvent = Extract<Doc<"chapterSegmentEvents">["event"], { kind: "egress" }>;
type Candidate = {
  trackSid: string;
  egressId: string;
  phase: "stopped" | "failed";
  conflict: boolean;
  pair?: { start: string; end: string };
};

const maxSegments = 64;
const maxEvents = 512;
const trackSidPattern = /^TR_[A-Za-z0-9_-]{1,120}$/;
const egressIdPattern = /^EG_[A-Za-z0-9_-]{1,120}$/;
const bindingFields = [
  "environment",
  "callId",
  "chapterId",
  "authorityRevision",
  "chapterRoomName",
  "roomSid",
  "remoteParticipantId",
  "childParticipantId",
  "supervisorParticipantId",
] as const satisfies readonly (keyof Recording["binding"])[];

function matchesRecording(segment: Segment, recording: Recording) {
  return (
    segment.schemaVersion === 1 &&
    segment.recordingId === recording._id &&
    bindingFields.every((field) => segment.chapter[field] === recording.binding[field]) &&
    trackSidPattern.test(segment.trackSid)
  );
}

function observeRuntime(candidate: Candidate, event: EgressEvent) {
  if (
    event.trackSid !== candidate.trackSid ||
    event.egressId !== candidate.egressId ||
    event.phase !== candidate.phase ||
    !validEgressRuntime(event)
  ) {
    candidate.conflict = true;
    return;
  }
  const { providerStartedAtNs: start, providerEndedAtNs: end } = event;
  if (start === undefined || end === undefined) return;
  if (candidate.pair && (candidate.pair.start !== start || candidate.pair.end !== end)) {
    candidate.conflict = true;
  }
  candidate.pair = { start, end };
}

export async function readEgressUsage(
  ctx: QueryCtx,
  chapter: Doc<"chapters">,
  call: Doc<"callSessions">,
): Promise<EgressUsage | undefined> {
  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (recordings.length !== 1) return;
  const [recording] = recordings;
  const { binding } = recording;
  if (
    recording.schemaVersion !== 1 ||
    call.chapterId !== chapter._id ||
    recording.callId !== call._id ||
    recording.chapterId !== chapter._id ||
    binding.callId !== call._id ||
    binding.chapterId !== chapter._id ||
    binding.environment !== call.environment ||
    !binding.chapterRoomName ||
    !binding.roomSid ||
    binding.chapterRoomName === call.adultLobby?.roomName ||
    binding.roomSid === call.adultLobby?.roomSid
  ) {
    return;
  }

  const segments = await ctx.db
    .query("chapterSegments")
    .withIndex("by_stream", (q) => q.eq("recordingId", recording._id))
    .take(maxSegments + 1);
  if (
    segments.length > maxSegments ||
    segments.some((segment) => !matchesRecording(segment, recording))
  ) {
    return;
  }
  const dispatched = segments.filter((segment) => segment.startDispatched);
  if (dispatched.length === 0) return;

  const trackCounts = new Map<string, number>();
  const egressCounts = new Map<string, number>();
  for (const { trackSid, observation } of dispatched) {
    trackCounts.set(trackSid, (trackCounts.get(trackSid) ?? 0) + 1);
    if (observation) {
      const { egressId } = observation;
      egressCounts.set(egressId, (egressCounts.get(egressId) ?? 0) + 1);
    }
  }

  const byTrack = new Map<string, Candidate>();
  const byEgress = new Map<string, Candidate>();
  for (const { trackSid, observation, open } of dispatched) {
    if (
      open ||
      !observation ||
      (observation.phase !== "stopped" && observation.phase !== "failed") ||
      !egressIdPattern.test(observation.egressId) ||
      trackCounts.get(trackSid) !== 1 ||
      egressCounts.get(observation.egressId) !== 1
    ) {
      continue;
    }
    const candidate: Candidate = {
      trackSid,
      egressId: observation.egressId,
      phase: observation.phase,
      conflict: false,
    };
    byTrack.set(trackSid, candidate);
    byEgress.set(candidate.egressId, candidate);
  }

  const events = await ctx.db
    .query("chapterSegmentEvents")
    .withIndex("by_track_kind", (q) => q.eq("recordingId", recording._id))
    .take(maxEvents + 1);
  if (events.length > maxEvents) return;
  for (const row of events) {
    const { event } = row;
    if (
      row.schemaVersion !== 1 ||
      row.recordingId !== recording._id ||
      event.kind !== "egress" ||
      (event.phase !== "stopped" && event.phase !== "failed") ||
      event.roomName !== binding.chapterRoomName ||
      event.roomSid !== binding.roomSid
    ) {
      continue;
    }
    const track = byTrack.get(event.trackSid);
    const egress = byEgress.get(event.egressId);
    if (track) observeRuntime(track, event);
    if (egress && egress !== track) observeRuntime(egress, event);
  }

  let measuredRecordings = 0;
  let observedRuntimeNs = 0n;
  for (const { conflict, pair } of byTrack.values()) {
    if (conflict || !pair) continue;
    measuredRecordings++;
    observedRuntimeNs += BigInt(pair.end) - BigInt(pair.start);
  }
  return {
    measuredRecordings,
    unmeasuredRecordings: dispatched.length - measuredRecordings,
    observedRuntimeNs: measuredRecordings === 0 ? null : observedRuntimeNs.toString(),
  };
}
