import type { ParticipantUsage } from "@storytime/validators";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

type PresenceEvent = Doc<"chapterPresenceEvents">;
type Connection = {
  binding: PresenceEvent;
  conflicted: boolean;
  joined?: PresenceEvent;
  left?: PresenceEvent;
};

const maxEvents = 512;
const opaqueId = /^[A-Za-z0-9_-]{1,256}$/;
const roomName = /^st-chapter-(development|test)-[0-9a-f]{40}$/;
const roleIdentity = {
  remote: /^chapter-remote-[0-9a-f]{40}$/,
  child: /^chapter-child-[0-9a-f]{40}$/,
};

function sameConnectionBinding(first: PresenceEvent, event: PresenceEvent) {
  return (
    first.role === event.role &&
    first.identity === event.identity &&
    first.authorityRevision === event.authorityRevision
  );
}

function sameDelivery(first: PresenceEvent, event: PresenceEvent) {
  return (
    first.connectionId === event.connectionId &&
    sameConnectionBinding(first, event) &&
    first.callVersion === event.callVersion &&
    first.kind === event.kind &&
    first.occurredAt === event.occurredAt
  );
}

function observeEndpoint(connection: Connection, event: PresenceEvent) {
  const endpoint = connection[event.kind];
  if (endpoint && endpoint.occurredAt !== event.occurredAt) {
    connection.conflicted = true;
    return;
  }
  // When several deliveries agree on the time, retain the version that constrains ordering most.
  if (
    !endpoint ||
    (event.kind === "joined"
      ? event.callVersion > endpoint.callVersion
      : event.callVersion < endpoint.callVersion)
  ) {
    connection[event.kind] = event;
  }
}

/** Summarizes accepted chapter-room observations for an already-authorized chapter and call. */
export async function readParticipantUsage(
  ctx: QueryCtx,
  chapter: Doc<"chapters">,
  call: Doc<"callSessions">,
): Promise<ParticipantUsage | undefined> {
  if (
    call.chapterId !== chapter._id ||
    call.familyId !== chapter.familyId ||
    call.profileId !== chapter.profileId ||
    !Number.isSafeInteger(call.version) ||
    !Number.isSafeInteger(call.authorityRevision)
  ) {
    return;
  }

  const events = await ctx.db
    .query("chapterPresenceEvents")
    .withIndex("by_chapter", (q) => q.eq("chapterId", chapter._id))
    .take(maxEvents + 1);
  const [room] = events;
  if (!room || events.length > maxEvents) return;

  // The ingest verifies the exact room and provision before storing a row. A mixed room or
  // provision leaves no way to determine the chapter's binding from the accepted history alone.
  const lobby = call.adultLobby;
  if (
    !roomName.test(room.roomName) ||
    !room.roomName.startsWith(`st-chapter-${call.environment}-`) ||
    !opaqueId.test(room.roomSid) ||
    !room.provisionIntentId ||
    room.roomName === lobby?.roomName ||
    room.roomSid === lobby?.roomSid
  ) {
    return;
  }

  const connections = new Map<string, Connection>();
  const deliveries = new Map<string, { event: PresenceEvent; connection: Connection }>();
  const identities = { remote: new Set<string>(), child: new Set<string>() };
  for (const event of events) {
    if (
      event.schemaVersion !== 1 ||
      event.chapterId !== chapter._id ||
      event.callId !== call._id ||
      event.environment !== call.environment ||
      event.roomName !== room.roomName ||
      event.roomSid !== room.roomSid ||
      event.provisionIntentId !== room.provisionIntentId ||
      !opaqueId.test(event.connectionId) ||
      !opaqueId.test(event.eventId) ||
      !Number.isSafeInteger(event.occurredAt) ||
      event.occurredAt < 0 ||
      !Number.isSafeInteger(event.callVersion) ||
      event.callVersion < 1 ||
      event.callVersion > call.version ||
      !Number.isSafeInteger(event.authorityRevision) ||
      event.authorityRevision < 1 ||
      event.authorityRevision > call.authorityRevision
    ) {
      return;
    }

    let connection = connections.get(event.connectionId);
    if (!connection) {
      connection = { binding: event, conflicted: false };
      connections.set(event.connectionId, connection);
    }
    if (
      !sameConnectionBinding(connection.binding, event) ||
      !roleIdentity[event.role].test(event.identity) ||
      event.identity === lobby?.remote.identity ||
      event.identity === lobby?.nearby.identity
    ) {
      connection.conflicted = true;
    }
    identities[event.role].add(event.identity);

    const previous = deliveries.get(event.eventId);
    if (!previous) {
      deliveries.set(event.eventId, { event, connection });
    } else if (!sameDelivery(previous.event, event)) {
      connection.conflicted = true;
      previous.connection.conflicted = true;
    }
    observeEndpoint(connection, event);
  }

  let measuredConnections = 0;
  let observedParticipantMs = 0;
  for (const { binding, conflicted, joined, left } of connections.values()) {
    if (
      conflicted ||
      identities[binding.role].size !== 1 ||
      !joined ||
      !left ||
      left.occurredAt < joined.occurredAt ||
      left.callVersion < joined.callVersion
    ) {
      continue;
    }
    measuredConnections++;
    observedParticipantMs += left.occurredAt - joined.occurredAt;
    if (!Number.isSafeInteger(observedParticipantMs)) return;
  }

  return {
    measuredConnections,
    unmeasuredConnections: connections.size - measuredConnections,
    observedParticipantMs: measuredConnections === 0 ? null : observedParticipantMs,
  };
}
