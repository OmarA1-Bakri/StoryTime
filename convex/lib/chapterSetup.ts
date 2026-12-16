import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { actingAdultDevice } from "./calls";
import { requireChapterActingDevice } from "./childMode";
import {
  chapterPresenceReadLimit,
  hasCurrentChapterAuthority,
  resolveRecordedChapterRoom,
  type RecordedChapterRoom,
} from "./chapterPresence";
import { renderChapterRecap } from "./chapterRecap";
import { checkRecordingAuthority } from "./chapterRecording";
import { chapterHardLimitMs, firstChapterCheckpointMs } from "./chapterSetupTables";
import { segmentSummary } from "./chapterSegments";
import { DomainError } from "./errors";

/**
 * Canonical five-choice story setup and first baton.
 *
 * The only client-supplied values are the call, the caller's own signed participant SID and
 * compare-and-set versions. The adult, trusted device, chapter role, both participant SIDs, the
 * provider room binding, the recording and the approved option catalogue are all derived from
 * persisted server evidence. There is no free-text choice, turn capture or AI call in setup.
 *
 * Every read and command re-derives the whole live authority chain in the same transaction:
 * authenticated adult and trusted device; an open, ACTIVE call; the exact recorded chapter room;
 * current family membership/consent/entitlement/devices/deletion precedence; recording phase
 * `recording` with provider-confirmed permissions for the current participant SIDs; exactly four
 * provider-confirmed active streams; and exactly one current signed connection per role whose SID
 * matches the caller's own supplied SID.
 *
 * Choices are strictly ordered categories (character, setting, problem, tone, visualFormat) with
 * alternating actors starting with the child: child, remote, child, remote, child. After five
 * choices the remote adult must explicitly lock. The lock runs three atomic changes in one
 * mutation: chapter `SETUP_IN_PROGRESS` -> `SEED_LOCKED` (+1), `SEED_LOCKED` -> `STORY_ACTIVE`
 * (+2), and allocation of the first OPEN baton at version 1 held by the remote identity. The call
 * version/authority revision and recording are never changed here.
 *
 * The seed, choices, ordered event ledger, receipts and baton are durable. A repeated request ID
 * replays only when the actor, SID, command, option and expected versions still match; the lock
 * can never be re-applied.
 */

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Profile = Doc<"profiles">;
type Recording = Doc<"chapterRecordings">;
type SetupState = Doc<"chapterSetupStates">;
type SetupReceipt = Doc<"chapterSetupReceipts">;
type Context = QueryCtx | MutationCtx;
type AgeBand = NonNullable<Profile["ageBand"]>;

export type ChapterSetupRole = "remote" | "child";
export type ChapterSetupPhase = "choosing" | "confirming" | "locked";
export type ChapterSetupCategory = "character" | "setting" | "problem" | "tone" | "visualFormat";

export type ChapterSetupOption = { id: string; label: string };
export type ChapterSetupChoice = {
  category: ChapterSetupCategory;
  optionId: string;
  label: string;
  role: ChapterSetupRole;
};

/** The exact client-visible projection. No family, adult, device, room or identity is exposed. */
export type ChapterSetupView = {
  callId: Id<"callSessions">;
  version: number;
  authorityRevision: number;
  chapterVersion: number;
  role: ChapterSetupRole;
  phase: ChapterSetupPhase;
  actor: ChapterSetupRole;
  category: ChapterSetupCategory | null;
  options: ChapterSetupOption[];
  choices: ChapterSetupChoice[];
  batonVersion: number;
  continuation?: { chapterNumber: number; title: string; summary: string };
};

export type ChapterSetupReadArgs = {
  callId: Id<"callSessions">;
  participantSid: string;
};

export type ChapterSetupCommandArgs = {
  callId: Id<"callSessions">;
  participantSid: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedChapterVersion: number;
  requestId: string;
  command: "choose" | "lock";
  optionId?: string;
};

export const chapterSetupCategories: readonly ChapterSetupCategory[] = [
  "character",
  "setting",
  "problem",
  "tone",
  "visualFormat",
];

/** Child chooses first; the remote adult confirms the lock after the fifth choice. */
const choiceRoles: readonly ChapterSetupRole[] = ["child", "remote", "child", "remote", "child"];

const catalogue = {
  "6-8": {
    character: [
      { id: "character-moon-cat", label: "Moon Cat" },
      { id: "character-brave-badger", label: "Brave Badger" },
      { id: "character-singing-whale", label: "Singing Whale" },
      { id: "character-tiny-dragon", label: "Tiny Dragon" },
    ],
    setting: [
      { id: "setting-cloud-garden", label: "Cloud Garden" },
      { id: "setting-crystal-cave", label: "Crystal Cave" },
      { id: "setting-candy-planet", label: "Candy Planet" },
      { id: "setting-sunken-library", label: "Sunken Library" },
    ],
    problem: [
      { id: "problem-lost-stars", label: "The stars have gone missing" },
      { id: "problem-giggling-fog", label: "A giggling fog will not stop" },
      { id: "problem-broken-bridge", label: "The moon bridge is broken" },
      { id: "problem-sleepy-sun", label: "The sun will not wake up" },
    ],
    tone: [
      { id: "tone-giggly", label: "Giggly and silly" },
      { id: "tone-brave", label: "Brave and bold" },
      { id: "tone-cozy", label: "Cozy and calm" },
      { id: "tone-mysterious", label: "Mysterious and sparkly" },
    ],
    visualFormat: [
      { id: "visual-format-picture-book", label: "Picture book" },
      { id: "visual-format-comic-panels", label: "Comic panels" },
      { id: "visual-format-puppet-show", label: "Puppet show" },
      { id: "visual-format-glow-scenes", label: "Glowing scenes" },
    ],
  },
  "9-10": {
    character: [
      { id: "character-storm-detective", label: "Storm Detective" },
      { id: "character-star-cartographer", label: "Star Cartographer" },
      { id: "character-robot-bard", label: "Robot Bard" },
      { id: "character-shadow-fox", label: "Shadow Fox" },
    ],
    setting: [
      { id: "setting-floating-market", label: "Floating Market" },
      { id: "setting-clockwork-forest", label: "Clockwork Forest" },
      { id: "setting-aurora-train", label: "Aurora Train" },
      { id: "setting-volcano-lab", label: "Volcano Lab" },
    ],
    problem: [
      { id: "problem-stolen-moonlight", label: "Moonlight has been stolen" },
      { id: "problem-time-loop", label: "The same afternoon keeps repeating" },
      { id: "problem-silent-orchestra", label: "The orchestra has lost its sound" },
      { id: "problem-rogue-comet", label: "A rogue comet is coming" },
    ],
    tone: [
      { id: "tone-thrilling", label: "Thrilling and suspenseful" },
      { id: "tone-heartwarming", label: "Heartwarming and hopeful" },
      { id: "tone-funny", label: "Funny and clever" },
      { id: "tone-wonder-filled", label: "Wonder-filled and strange" },
    ],
    visualFormat: [
      { id: "visual-format-graphic-novel", label: "Graphic novel" },
      { id: "visual-format-storyboard", label: "Storyboard" },
      { id: "visual-format-miniature-world", label: "Miniature world" },
      { id: "visual-format-constellation-art", label: "Constellation art" },
    ],
  },
  "11-12": {
    character: [
      { id: "character-rebel-inventor", label: "Rebel Inventor" },
      { id: "character-memory-keeper", label: "Memory Keeper" },
      { id: "character-desert-pilot", label: "Desert Pilot" },
      { id: "character-ghost-cartographer", label: "Ghost Cartographer" },
    ],
    setting: [
      { id: "setting-drowned-city", label: "Drowned City" },
      { id: "setting-orbit-station", label: "Orbit Station" },
      { id: "setting-midnight-archive", label: "Midnight Archive" },
      { id: "setting-glass-desert", label: "Glass Desert" },
    ],
    problem: [
      { id: "problem-lost-compass", label: "The compass points to lost memories" },
      { id: "problem-countdown", label: "A countdown no one understands" },
      { id: "problem-rival-crew", label: "A rival crew claims the map" },
      { id: "problem-vanishing-constellation", label: "A constellation is vanishing" },
    ],
    tone: [
      { id: "tone-tense", label: "Tense and cinematic" },
      { id: "tone-wry", label: "Wry and adventurous" },
      { id: "tone-eerie", label: "Eerie and atmospheric" },
      { id: "tone-uplifting", label: "Uplifting and epic" },
    ],
    visualFormat: [
      { id: "visual-format-cinematic", label: "Cinematic frames" },
      { id: "visual-format-ink-sketch", label: "Ink sketchbook" },
      { id: "visual-format-holographic", label: "Holographic maps" },
      { id: "visual-format-mythic-mural", label: "Mythic mural" },
    ],
  },
} as const satisfies Record<AgeBand, Record<ChapterSetupCategory, readonly ChapterSetupOption[]>>;

const participantSidPattern = /^PA_[A-Za-z0-9_-]{1,253}$/;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const optionIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** The chapter states in which setup authority can still be current. */
const setupChapterStatuses = new Set<Chapter["status"]>([
  "SETUP_IN_PROGRESS",
  "SEED_LOCKED",
  "STORY_ACTIVE",
  "CHECKPOINT",
]);
const lockedChapterStatuses = new Set<Chapter["status"]>([
  "SEED_LOCKED",
  "STORY_ACTIVE",
  "CHECKPOINT",
]);

export function sandboxEnvironment(): "development" | "test" | null {
  const environment = process.env.APP_ENV;
  return environment === "development" || environment === "test" ? environment : null;
}

export function validVersion(value: number, minimum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum;
}

export function validParticipantSid(value: string): boolean {
  return participantSidPattern.test(value);
}

function validCommandArgs(args: ChapterSetupCommandArgs): boolean {
  if (
    !validParticipantSid(args.participantSid) ||
    !requestIdPattern.test(args.requestId) ||
    !validVersion(args.expectedCallVersion, 1) ||
    !validVersion(args.expectedAuthorityRevision, 1) ||
    !validVersion(args.expectedChapterVersion, 1)
  ) {
    return false;
  }
  if (args.command === "choose") {
    return typeof args.optionId === "string" && optionIdPattern.test(args.optionId);
  }
  if (args.command === "lock") return args.optionId === undefined;
  return false;
}

function roleFor(call: Call, device: Doc<"trustedDevices">): ChapterSetupRole | null {
  if (call.callerAdultId === call.recipientAdultId) return null;
  if (!call.recipientDeviceId || call.callerDeviceId === call.recipientDeviceId) return null;
  if (device._id === call.callerDeviceId && device.adultUserId === call.callerAdultId) {
    return "remote";
  }
  if (device._id === call.recipientDeviceId && device.adultUserId === call.recipientAdultId) {
    return "child";
  }
  return null;
}

export function chapterIdentity(room: RecordedChapterRoom, role: ChapterSetupRole): string {
  return role === "remote" ? room.binding.remoteParticipantId : room.binding.childParticipantId;
}

function optionsFor(
  ageBand: AgeBand,
  category: ChapterSetupCategory,
): readonly ChapterSetupOption[] {
  return catalogue[ageBand][category];
}

function findOption(
  ageBand: AgeBand,
  category: ChapterSetupCategory,
  optionId: string,
): ChapterSetupOption | null {
  return optionsFor(ageBand, category).find((option) => option.id === optionId) ?? null;
}

function isChapterSetupAgeBand(ageBand: unknown): ageBand is AgeBand {
  return ageBand === "6-8" || ageBand === "9-10" || ageBand === "11-12";
}

export function resolveChapterSetupSeed(
  ageBand: unknown,
  seed: unknown,
): Record<ChapterSetupCategory, ChapterSetupOption> | null {
  if (
    !isChapterSetupAgeBand(ageBand) ||
    typeof seed !== "object" ||
    seed === null ||
    Object.keys(seed).length !== chapterSetupCategories.length
  ) {
    return null;
  }
  const options = new Map<ChapterSetupCategory, ChapterSetupOption>();
  for (const category of chapterSetupCategories) {
    if (!Object.hasOwn(seed, category)) return null;
    const optionId: unknown = Reflect.get(seed, category);
    const option = typeof optionId === "string" ? findOption(ageBand, category, optionId) : null;
    if (!option) return null;
    options.set(category, option);
  }
  return Object.fromEntries(options) as Record<ChapterSetupCategory, ChapterSetupOption>;
}

const expireBatonRef = makeFunctionReference<"mutation", { batonId: Id<"chapterBatons"> }>(
  "chapterTurns:expire",
);

export async function allocateChapterTurn(
  ctx: MutationCtx,
  baton: Doc<"chapterBatons">,
  recordingId: Id<"chapterRecordings">,
  sequence: number,
  openedAt: number,
) {
  return ctx.db.insert("chapterTurns", {
    schemaVersion: 1,
    callId: baton.callId,
    chapterId: baton.chapterId,
    batonId: baton._id,
    recordingId,
    role: baton.holderRole,
    speakerId: baton.holderParticipantId,
    sequence,
    openedBatonVersion: baton.version,
    openedAt,
    state: { kind: "open" },
  });
}

function expectedActor(choiceCount: number): ChapterSetupRole {
  return choiceCount >= 5 ? "remote" : choiceRoles[choiceCount];
}

function expectedCategory(choiceCount: number): ChapterSetupCategory | null {
  return choiceCount >= 5 ? null : chapterSetupCategories[choiceCount];
}

function expectedPhase(choiceCount: number): ChapterSetupPhase {
  return choiceCount >= 5 ? "confirming" : "choosing";
}

export function isDenial(error: unknown): boolean {
  return error instanceof DomainError || error instanceof ConvexError;
}

type Connections = { remote: string | null; child: string | null };

/**
 * Latest signed connection per role for the recorded room. Every retained row must name the exact
 * room incarnation and current authority revision; the latest event per connection decides
 * presence, and more than one joined connection for a role is ambiguous and fails closed.
 */
async function readSetupConnections(
  ctx: Context,
  room: RecordedChapterRoom,
  now: number,
): Promise<Connections | null> {
  const rows = await ctx.db
    .query("chapterPresence")
    .withIndex("by_call", (q) => q.eq("callId", room.call._id))
    .take(chapterPresenceReadLimit);
  if (rows.length >= chapterPresenceReadLimit) return null;

  const latest = new Map<string, Doc<"chapterPresence">>();
  for (const row of rows) {
    const identity = chapterIdentity(room, row.role);
    if (
      row.schemaVersion !== 1 ||
      row.environment !== room.environment ||
      row.callId !== room.call._id ||
      row.chapterId !== room.chapter._id ||
      row.provisionIntentId !== room.provision._id ||
      row.roomName !== room.binding.chapterRoomName ||
      row.roomSid !== room.binding.roomSid ||
      row.callVersion > room.call.version ||
      row.authorityRevision !== room.call.authorityRevision ||
      row.identity !== identity ||
      !validParticipantSid(row.connectionId) ||
      !Number.isSafeInteger(row.occurredAt) ||
      row.occurredAt > now
    ) {
      return null;
    }
    const previous = latest.get(row.connectionId);
    if (
      !previous ||
      row.occurredAt > previous.occurredAt ||
      (row.occurredAt === previous.occurredAt && row.kind === "left")
    ) {
      latest.set(row.connectionId, row);
    }
  }

  const joined: Record<ChapterSetupRole, Set<string>> = {
    remote: new Set<string>(),
    child: new Set<string>(),
  };
  for (const row of latest.values()) {
    if (row.kind === "joined") joined[row.role].add(row.connectionId);
  }
  if (joined.remote.size > 1 || joined.child.size > 1) return null;
  return {
    remote: [...joined.remote][0] ?? null,
    child: [...joined.child][0] ?? null,
  };
}

export type LiveSetupAuthority = {
  environment: Call["environment"];
  call: Call;
  chapter: Chapter;
  profile: Extract<Profile, { ageBand: AgeBand }>;
  recording: Recording;
  room: RecordedChapterRoom;
  connections: Record<ChapterSetupRole, string>;
};

type SetupAuthority = LiveSetupAuthority & { role: ChapterSetupRole };

/**
 * Re-derives the complete live setup authority. Any missing, stale, ambiguous or revoked element
 * returns `null`; nothing is repaired or created on a read.
 */
export async function readLiveSetupAuthority(
  ctx: Context,
  environment: Call["environment"],
  callId: Id<"callSessions">,
  now: number,
  observeHardEnd = false,
): Promise<LiveSetupAuthority | null> {
  const call = await ctx.db.get(callId);
  if (
    !call ||
    call.schemaVersion !== 1 ||
    call.environment !== environment ||
    !call.open ||
    call.status !== "ACTIVE" ||
    !validVersion(call.version, 1) ||
    !validVersion(call.authorityRevision, 1)
  ) {
    return null;
  }
  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.schemaVersion !== 1 ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    !setupChapterStatuses.has(chapter.status)
  ) {
    return null;
  }

  const room = await resolveRecordedChapterRoom(ctx, call._id);
  if (!room) return null;
  if (!(await hasCurrentChapterAuthority(ctx, room.call, now))) return null;

  const recordings = await ctx.db
    .query("chapterRecordings")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (recordings.length !== 1) return null;
  const recording = recordings[0];
  if (recording.phase !== "recording") return null;
  if (!(await checkRecordingAuthority(ctx, recording._id, now, observeHardEnd))) return null;

  const summary = await segmentSummary(ctx, recording._id, now);
  if (summary.activeStreams !== 4) return null;

  const connections = await readSetupConnections(ctx, room, now);
  if (!connections || connections.remote === null || connections.child === null) return null;
  if (
    connections.remote !== recording.remoteParticipantSid ||
    connections.child !== recording.childParticipantSid
  ) {
    return null;
  }
  const profile = await ctx.db.get(call.profileId);
  if (!profile || profile.familyId !== call.familyId || profile.status !== "active") return null;
  if (!isChapterSetupAgeBand(profile.ageBand)) return null;

  return {
    environment,
    call: room.call,
    chapter,
    profile,
    recording,
    room,
    connections: { remote: connections.remote, child: connections.child },
  };
}

export async function readSetupAuthority(
  ctx: Context,
  environment: Call["environment"],
  device: Doc<"trustedDevices">,
  callId: Id<"callSessions">,
  participantSid: string,
  now: number,
  observeHardEnd = false,
): Promise<SetupAuthority | null> {
  const call = await ctx.db.get(callId);
  const role = call && roleFor(call, device);
  if (!role) return null;
  const authority = await readLiveSetupAuthority(ctx, environment, callId, now, observeHardEnd);
  return authority?.connections[role] === participantSid ? { ...authority, role } : null;
}

async function readSetupState(
  ctx: Context,
  callId: Id<"callSessions">,
): Promise<{ state: SetupState | null; invalid: boolean }> {
  const rows = await ctx.db
    .query("chapterSetupStates")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(2);
  if (rows.length > 1) return { state: null, invalid: true };
  return { state: rows[0] ?? null, invalid: false };
}

function sameBinding(state: SetupState, room: RecordedChapterRoom): boolean {
  const left = state.binding;
  const right = room.binding;
  return (
    left.environment === right.environment &&
    left.callId === right.callId &&
    left.chapterId === right.chapterId &&
    left.authorityRevision === right.authorityRevision &&
    left.chapterRoomName === right.chapterRoomName &&
    left.roomSid === right.roomSid &&
    left.remoteParticipantId === right.remoteParticipantId &&
    left.childParticipantId === right.childParticipantId &&
    left.supervisorParticipantId === right.supervisorParticipantId
  );
}

function seedMatchesChoices(seed: NonNullable<SetupState["seed"]>, choices: SetupState["choices"]) {
  if (choices.length !== 5) return false;
  const byCategory = new Map(choices.map((choice) => [choice.category, choice.label]));
  return chapterSetupCategories.every((category) => byCategory.get(category) === seed[category]);
}

/**
 * Full structural validation of the persisted setup row against the exact room and catalogue.
 * Ambiguous, out-of-order, replayed or tampered evidence fails closed.
 */
function stateMatches(state: SetupState, authority: LiveSetupAuthority): boolean {
  const { room, call, chapter, profile } = authority;
  if (
    state.schemaVersion !== 1 ||
    state.environment !== room.environment ||
    state.familyId !== call.familyId ||
    state.profileId !== call.profileId ||
    state.callId !== call._id ||
    state.chapterId !== chapter._id ||
    state.recordingId !== authority.recording._id ||
    !sameBinding(state, room) ||
    !validVersion(state.chapterVersion, 1) ||
    !validVersion(state.batonVersion, 0) ||
    !Number.isSafeInteger(state.createdAt) ||
    !Number.isSafeInteger(state.updatedAt) ||
    state.updatedAt < state.createdAt ||
    state.choices.length > 5
  ) {
    return false;
  }

  const choices = state.choices;
  for (const [index, choice] of choices.entries()) {
    if (
      choice.sequence !== index + 1 ||
      choice.category !== chapterSetupCategories[index] ||
      choice.role !== choiceRoles[index] ||
      !Number.isSafeInteger(choice.decidedAt) ||
      choice.decidedAt < state.createdAt ||
      choice.decidedAt > state.updatedAt
    ) {
      return false;
    }
    const option = findOption(profile.ageBand, choice.category, choice.optionId);
    if (!option || option.label !== choice.label) return false;
  }
  if (new Set(choices.map((choice) => choice.optionId)).size !== choices.length) return false;

  if (state.phase === "locked") {
    return (
      choices.length === 5 &&
      state.actor === "remote" &&
      state.category === undefined &&
      state.batonVersion === 1 &&
      state.seed !== undefined &&
      seedMatchesChoices(state.seed, choices) &&
      validVersion(state.lockedFromVersion ?? 0, 1) &&
      state.chapterVersion === (state.lockedFromVersion ?? 0) + 2 &&
      Number.isSafeInteger(state.lockedAt) &&
      (state.lockedAt ?? 0) >= state.createdAt &&
      (state.lockedAt ?? 0) <= state.updatedAt &&
      state.lockedByAdultId !== undefined &&
      state.lockedByDeviceId !== undefined &&
      lockedChapterStatuses.has(chapter.status) &&
      chapter.version >= state.chapterVersion
    );
  }

  return (
    state.seed === undefined &&
    state.batonVersion === 0 &&
    state.lockedAt === undefined &&
    state.lockedFromVersion === undefined &&
    state.lockedByAdultId === undefined &&
    state.lockedByDeviceId === undefined &&
    chapter.status === "SETUP_IN_PROGRESS" &&
    chapter.version === state.chapterVersion &&
    state.phase === expectedPhase(choices.length) &&
    state.actor === expectedActor(choices.length) &&
    state.category === (expectedCategory(choices.length) ?? undefined)
  );
}

export async function readLockedSetup(ctx: Context, authority: LiveSetupAuthority) {
  const { state, invalid } = await readSetupState(ctx, authority.call._id);
  return !invalid && state?.phase === "locked" && stateMatches(state, authority) ? state : null;
}

function optionsView(options: readonly ChapterSetupOption[]): ChapterSetupOption[] {
  return options.map((option) => ({ id: option.id, label: option.label }));
}

function setupContinuation(authority: SetupAuthority): ChapterSetupView["continuation"] {
  const { chapter, call, profile } = authority;
  const lineage = chapter.continuation;
  if (
    !lineage ||
    !validVersion(lineage.chapterNumber, 2) ||
    !/^[0-9a-f]{64}$/.test(lineage.lineageKey)
  ) {
    return undefined;
  }

  const options = resolveChapterSetupSeed(profile.ageBand, call.continuationSeedOptionIds);
  const recap = options && renderChapterRecap(options);
  return recap ? { chapterNumber: lineage.chapterNumber, ...recap } : undefined;
}

function viewFor(
  authority: SetupAuthority,
  state: Pick<SetupState, "phase" | "actor" | "category" | "choices" | "batonVersion">,
  chapterVersion = authority.chapter.version,
): ChapterSetupView {
  const category = state.phase === "choosing" ? (state.category ?? null) : null;
  const continuation = state.phase === "locked" ? undefined : setupContinuation(authority);
  return {
    callId: authority.call._id,
    version: authority.call.version,
    authorityRevision: authority.call.authorityRevision,
    chapterVersion,
    role: authority.role,
    phase: state.phase,
    actor: state.actor,
    category,
    options: category ? optionsView(optionsFor(authority.profile.ageBand, category)) : [],
    choices: state.choices.map((choice) => ({
      category: choice.category,
      optionId: choice.optionId,
      label: choice.label,
      role: choice.role,
    })),
    batonVersion: state.batonVersion,
    ...(continuation && { continuation }),
  };
}

type ReceiptLookup = { receipt: SetupReceipt | null; invalid: boolean };

async function readSetupReceipt(
  ctx: Context,
  callId: Id<"callSessions">,
  deviceId: Id<"trustedDevices">,
  requestId: string,
): Promise<ReceiptLookup> {
  const rows = await ctx.db
    .query("chapterSetupReceipts")
    .withIndex("by_call_device_request", (q) =>
      q.eq("callId", callId).eq("deviceId", deviceId).eq("requestId", requestId),
    )
    .take(2);
  if (rows.length > 1) return { receipt: null, invalid: true };
  return { receipt: rows[0] ?? null, invalid: false };
}

function receiptMatches(
  receipt: SetupReceipt,
  args: ChapterSetupCommandArgs,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
): boolean {
  return (
    receipt.callId === args.callId &&
    receipt.adultId === adultId &&
    receipt.deviceId === deviceId &&
    receipt.participantSid === args.participantSid &&
    receipt.requestId === args.requestId &&
    receipt.command === args.command &&
    receipt.optionId === args.optionId &&
    receipt.expectedCallVersion === args.expectedCallVersion &&
    receipt.expectedAuthorityRevision === args.expectedAuthorityRevision &&
    receipt.expectedChapterVersion === args.expectedChapterVersion
  );
}

async function writeReceipt(
  ctx: MutationCtx,
  args: ChapterSetupCommandArgs,
  adultId: Id<"users">,
  deviceId: Id<"trustedDevices">,
  authority: SetupAuthority,
  result: {
    sequence: number;
    phase: ChapterSetupPhase;
    callVersion: number;
    authorityRevision: number;
    chapterVersion: number;
    batonVersion: number;
  },
  timestamp: number,
) {
  await ctx.db.insert("chapterSetupReceipts", {
    callId: args.callId,
    chapterId: authority.chapter._id,
    adultId,
    deviceId,
    participantSid: args.participantSid,
    requestId: args.requestId,
    command: args.command,
    category: args.command === "choose" ? chapterSetupCategories[result.sequence - 1] : undefined,
    optionId: args.optionId,
    expectedCallVersion: args.expectedCallVersion,
    expectedAuthorityRevision: args.expectedAuthorityRevision,
    expectedChapterVersion: args.expectedChapterVersion,
    resultSequence: result.sequence,
    resultPhase: result.phase,
    resultCallVersion: result.callVersion,
    resultAuthorityRevision: result.authorityRevision,
    resultChapterVersion: result.chapterVersion,
    resultBatonVersion: result.batonVersion,
    createdAt: timestamp,
  });
}

async function writeEvent(
  ctx: MutationCtx,
  args: {
    authority: SetupAuthority;
    setupId: Id<"chapterSetupStates">;
    sequence: number;
    kind: "seed_choice" | "seed_lock" | "baton_open";
    role: ChapterSetupRole;
    category?: ChapterSetupCategory;
    optionId?: string;
    label?: string;
    chapterVersion: number;
    batonVersion: number;
    occurredAt: number;
    requestId: string;
  },
) {
  const { authority } = args;
  await ctx.db.insert("chapterSetupEvents", {
    schemaVersion: 1,
    callId: authority.call._id,
    chapterId: authority.chapter._id,
    setupId: args.setupId,
    sequence: args.sequence,
    kind: args.kind,
    role: args.role,
    category: args.category,
    optionId: args.optionId,
    label: args.label,
    callVersion: authority.call.version,
    authorityRevision: authority.call.authorityRevision,
    chapterVersion: args.chapterVersion,
    batonVersion: args.batonVersion,
    occurredAt: args.occurredAt,
    recordingOffsetMs: args.occurredAt - authority.recording.startedAt,
    idempotencyKey: `setup:${args.requestId}:${args.kind}`,
    createdAt: args.occurredAt,
  });
}

async function auditSetup(
  ctx: MutationCtx,
  adultId: Id<"users">,
  action: "chapter_setup.choice" | "chapter_setup.locked",
  setupId: Id<"chapterSetupStates">,
  metadata: Record<string, string | number | undefined>,
  timestamp: number,
) {
  await ctx.db.insert("auditLogs", {
    actorUserId: adultId,
    action,
    targetType: "chapter_setup_state",
    targetId: setupId,
    metadata,
    createdAt: timestamp,
  });
}

/** Authenticated read. Anything unavailable, stale or revoked returns `null`. */
export async function readChapterSetup(
  ctx: QueryCtx,
  args: ChapterSetupReadArgs,
): Promise<ChapterSetupView | null> {
  const environment = sandboxEnvironment();
  if (!environment || !validParticipantSid(args.participantSid)) return null;
  const timestamp = Date.now();

  let device: Doc<"trustedDevices">;
  try {
    ({ device } = await requireChapterActingDevice(ctx, environment, args.callId));
  } catch (error) {
    if (isDenial(error)) return null;
    throw error;
  }

  try {
    const authority = await readSetupAuthority(
      ctx,
      environment,
      device,
      args.callId,
      args.participantSid,
      timestamp,
    );
    if (!authority) return null;
    const { state, invalid } = await readSetupState(ctx, args.callId);
    if (invalid) return null;
    if (!state) {
      if (authority.chapter.status !== "SETUP_IN_PROGRESS") return null;
      return viewFor(authority, {
        phase: "choosing",
        actor: expectedActor(0),
        category: chapterSetupCategories[0],
        choices: [],
        batonVersion: 0,
      });
    }
    if (!stateMatches(state, authority)) return null;
    return viewFor(authority, state);
  } catch (error) {
    if (isDenial(error)) return null;
    throw error;
  }
}

/**
 * One compare-and-set setup command. A repeated request ID replays the authorized current view;
 * a changed command, option, SID, actor or expected version returns `null`.
 */
export async function commandChapterSetup(
  ctx: MutationCtx,
  args: ChapterSetupCommandArgs,
): Promise<ChapterSetupView | null> {
  if (!validCommandArgs(args)) return null;
  const environment = sandboxEnvironment();
  if (!environment) return null;
  const timestamp = Date.now();

  let adult: Doc<"users">;
  let device: Doc<"trustedDevices">;
  try {
    ({ adult, device } =
      args.command === "lock"
        ? await actingAdultDevice(ctx, environment)
        : await requireChapterActingDevice(ctx, environment, args.callId));
  } catch (error) {
    if (isDenial(error)) return null;
    throw error;
  }

  try {
    const call = await ctx.db.get(args.callId);
    if (
      !call ||
      call.schemaVersion !== 1 ||
      call.environment !== environment ||
      !call.open ||
      call.status !== "ACTIVE" ||
      call.version !== args.expectedCallVersion ||
      call.authorityRevision !== args.expectedAuthorityRevision
    ) {
      return null;
    }
    const role = roleFor(call, device);
    if (!role) return null;

    const lookup = await readSetupReceipt(ctx, call._id, device._id, args.requestId);
    if (lookup.invalid) return null;
    if (lookup.receipt) {
      if (!receiptMatches(lookup.receipt, args, adult._id, device._id)) return null;
      const authority = await readSetupAuthority(
        ctx,
        environment,
        device,
        call._id,
        args.participantSid,
        timestamp,
      );
      if (!authority) return null;
      const { state, invalid } = await readSetupState(ctx, call._id);
      if (invalid || !state || !stateMatches(state, authority)) return null;
      // A receipt replays only while its exact result is still current. A peer command that has
      // advanced the setup makes the old request stale rather than returning an unrelated view.
      if (
        state.phase !== lookup.receipt.resultPhase ||
        state.choices.length !== lookup.receipt.resultSequence
      ) {
        return null;
      }
      return viewFor(authority, state);
    }

    const chapter = await ctx.db.get(call.chapterId);
    if (
      !chapter ||
      chapter.schemaVersion !== 1 ||
      chapter.familyId !== call.familyId ||
      chapter.profileId !== call.profileId ||
      chapter.status !== "SETUP_IN_PROGRESS" ||
      chapter.version !== args.expectedChapterVersion
    ) {
      return null;
    }

    const authority = await readSetupAuthority(
      ctx,
      environment,
      device,
      call._id,
      args.participantSid,
      timestamp,
    );
    if (!authority || authority.chapter.version !== args.expectedChapterVersion) return null;

    const { state, invalid } = await readSetupState(ctx, call._id);
    if (invalid) return null;

    if (args.command === "lock") {
      if (!state || !stateMatches(state, authority)) return null;
      if (role !== "remote" || state.phase !== "confirming" || state.choices.length !== 5) {
        return null;
      }
      if (authority.chapter.status !== "SETUP_IN_PROGRESS") return null;
      const { startedAt } = authority.recording;
      const deadline = startedAt + firstChapterCheckpointMs;
      if (timestamp >= startedAt + chapterHardLimitMs || timestamp < startedAt) return null;

      const batons = await ctx.db
        .query("chapterBatons")
        .withIndex("by_call", (q) => q.eq("callId", args.callId))
        .take(2);
      if (batons.length !== 0) return null;

      const fromVersion = authority.chapter.version;
      const seedLockedVersion = fromVersion + 1;
      const storyActiveVersion = fromVersion + 2;
      const seed = {
        character: state.choices[0].label,
        setting: state.choices[1].label,
        problem: state.choices[2].label,
        tone: state.choices[3].label,
        visualFormat: state.choices[4].label,
      };
      if (!seedMatchesChoices(seed, state.choices)) return null;

      // The two versioned chapter transitions are atomic with the baton allocation. A crash can
      // never leave SEED_LOCKED without the first baton or STORY_ACTIVE without an immutable seed.
      await ctx.db.patch(authority.chapter._id, {
        status: "SEED_LOCKED",
        version: seedLockedVersion,
        updatedAt: timestamp,
      });
      await ctx.db.patch(authority.chapter._id, {
        status: "STORY_ACTIVE",
        version: storyActiveVersion,
        updatedAt: timestamp,
      });
      const batonId = await ctx.db.insert("chapterBatons", {
        schemaVersion: 1,
        callId: authority.call._id,
        chapterId: authority.chapter._id,
        setupId: state._id,
        version: 1,
        status: "OPEN",
        holderRole: "remote",
        holderParticipantId: authority.room.binding.remoteParticipantId,
        openedAt: timestamp,
        expiresAt: deadline,
        checkpointAt: deadline,
        chapterVersion: storyActiveVersion,
        callVersion: authority.call.version,
        authorityRevision: authority.call.authorityRevision,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      const baton = await ctx.db.get(batonId);
      if (!baton) throw new Error("Missing initial chapter baton");
      const currentTurnId = await allocateChapterTurn(
        ctx,
        baton,
        authority.recording._id,
        1,
        timestamp,
      );
      await ctx.db.patch(batonId, { currentTurnId, dueAt: deadline });
      await ctx.scheduler.runAt(deadline, expireBatonRef, { batonId });
      await ctx.db.patch(state._id, {
        phase: "locked",
        actor: "remote",
        category: undefined,
        seed,
        batonVersion: 1,
        chapterVersion: storyActiveVersion,
        lockedFromVersion: fromVersion,
        lockedAt: timestamp,
        lockedByAdultId: adult._id,
        lockedByDeviceId: device._id,
        updatedAt: timestamp,
      });
      await writeEvent(ctx, {
        authority,
        setupId: state._id,
        sequence: 6,
        kind: "seed_lock",
        role: "remote",
        chapterVersion: seedLockedVersion,
        batonVersion: 0,
        occurredAt: timestamp,
        requestId: args.requestId,
      });
      await writeEvent(ctx, {
        authority,
        setupId: state._id,
        sequence: 7,
        kind: "baton_open",
        role: "remote",
        chapterVersion: storyActiveVersion,
        batonVersion: 1,
        occurredAt: timestamp,
        requestId: args.requestId,
      });
      await auditSetup(
        ctx,
        adult._id,
        "chapter_setup.locked",
        state._id,
        {
          batonVersion: 1,
          chapterVersion: storyActiveVersion,
          choiceCount: 5,
        },
        timestamp,
      );
      await writeReceipt(
        ctx,
        args,
        adult._id,
        device._id,
        authority,
        {
          sequence: 5,
          phase: "locked",
          callVersion: authority.call.version,
          authorityRevision: authority.call.authorityRevision,
          chapterVersion: storyActiveVersion,
          batonVersion: 1,
        },
        timestamp,
      );
      return viewFor(
        authority,
        { phase: "locked", actor: "remote", choices: state.choices, batonVersion: 1 },
        storyActiveVersion,
      );
    }

    // choose
    const choiceCount = state?.choices.length ?? 0;
    if (choiceCount >= 5) return null;
    if (!state && authority.chapter.status !== "SETUP_IN_PROGRESS") return null;
    if (state && !stateMatches(state, authority)) return null;

    const category = expectedCategory(choiceCount);
    const actor = expectedActor(choiceCount);
    if (!category || role !== actor || authority.chapter.status !== "SETUP_IN_PROGRESS") {
      return null;
    }
    if (state && (state.phase !== "choosing" || state.actor !== actor)) return null;
    if (state && state.category !== category) return null;

    const optionId = args.optionId;
    if (typeof optionId !== "string") return null;
    const option = findOption(authority.profile.ageBand, category, optionId);
    if (!option) return null;
    if (state?.choices.some((choice) => choice.optionId === optionId)) return null;

    const choice = {
      category,
      optionId: option.id,
      label: option.label,
      role,
      sequence: choiceCount + 1,
      decidedAt: timestamp,
    };
    const nextChoices = [...(state?.choices ?? []), choice];
    const nextCount = nextChoices.length;
    const nextPhase = expectedPhase(nextCount);
    const nextActor = expectedActor(nextCount);
    const nextCategory = expectedCategory(nextCount) ?? undefined;
    const chapterVersion = authority.chapter.version;

    let setupId: Id<"chapterSetupStates">;
    if (state) {
      setupId = state._id;
      await ctx.db.patch(state._id, {
        choices: nextChoices,
        phase: nextPhase,
        actor: nextActor,
        category: nextCategory,
        chapterVersion,
        updatedAt: timestamp,
      });
    } else {
      setupId = await ctx.db.insert("chapterSetupStates", {
        schemaVersion: 1,
        environment: authority.environment,
        familyId: authority.call.familyId,
        profileId: authority.call.profileId,
        callId: authority.call._id,
        chapterId: authority.chapter._id,
        recordingId: authority.recording._id,
        binding: authority.room.binding,
        phase: nextPhase,
        actor: nextActor,
        category: nextCategory,
        choices: nextChoices,
        batonVersion: 0,
        chapterVersion,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
    }
    await writeEvent(ctx, {
      authority,
      setupId,
      sequence: nextCount,
      kind: "seed_choice",
      role,
      category,
      optionId: option.id,
      label: option.label,
      chapterVersion,
      batonVersion: 0,
      occurredAt: timestamp,
      requestId: args.requestId,
    });
    await auditSetup(
      ctx,
      adult._id,
      "chapter_setup.choice",
      setupId,
      { category, role, sequence: nextCount, chapterVersion },
      timestamp,
    );
    await writeReceipt(
      ctx,
      args,
      adult._id,
      device._id,
      authority,
      {
        sequence: nextCount,
        phase: nextPhase,
        callVersion: authority.call.version,
        authorityRevision: authority.call.authorityRevision,
        chapterVersion,
        batonVersion: 0,
      },
      timestamp,
    );
    return viewFor(authority, {
      phase: nextPhase,
      actor: nextActor,
      category: nextCategory,
      choices: nextChoices,
      batonVersion: 0,
    });
  } catch (error) {
    if (isDenial(error)) return null;
    throw error;
  }
}
