import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { maxCompositionThumbnailBytes } from "../../../packages/validators/src/chapterComposition";
import type { ChapterDeletionStatus } from "../../../packages/validators/src/chapterDeletion";
import type {
  chapterPurgeClaimSchema,
  chapterPurgeFenceSchema,
  ChapterPurgeOutcome,
} from "../../../packages/validators/src/chapterPurge";
import { createInvitationFixture, type Database, type Row } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, internalQueryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { internalMutation: internalMutationGeneric, internalQuery: internalQueryGeneric };
});

type Context = { db: Database };
type Fence = ReturnType<typeof chapterPurgeFenceSchema.parse>;
type Claim = ReturnType<typeof chapterPurgeClaimSchema.parse>;

const { authorizePurge, claimPurge, commitPurge, heartbeatPurge, listReadyPurges, reconcilePurge } =
  await vi.importActual<{
    authorizePurge(
      ctx: Context,
      fence: Fence,
      version: string | null,
      now: number,
    ): Promise<boolean>;
    claimPurge(
      ctx: Context,
      id: string,
      captureEnabled: boolean,
      now: number,
    ): Promise<Claim | null>;
    commitPurge(
      ctx: Context,
      fence: Fence,
      outcome: ChapterPurgeOutcome,
      now: number,
      sha256?: string,
    ): Promise<string>;
    heartbeatPurge(ctx: Context, fence: Fence, now: number): Promise<boolean>;
    listReadyPurges(ctx: Context): Promise<string[]>;
    reconcilePurge(
      ctx: Context,
      id: string,
      now: number,
    ): Promise<ChapterDeletionStatus["status"] | null>;
  }>("../../../convex/lib/chapterPurge");

const { reconcile } = await vi.importActual<{
  reconcile: {
    _handler(
      ctx: Context,
      args: { deletionId: string },
    ): Promise<ChapterDeletionStatus["status"] | null>;
  };
}>("../../../convex/chapterPurge");

type PromptTarget = { jobId: string };
type PromptFence = PromptTarget & { version: number; workerId: string };
const {
  authorizeCallPromptDispatch,
  maintainCallPrompt,
  purgeCallPrompt,
  recordCallPromptReceipt,
} = await vi.importActual<{
  authorizeCallPromptDispatch(ctx: Context, fence: PromptFence, now: number): Promise<unknown>;
  maintainCallPrompt(ctx: Context, target: PromptTarget, now: number): Promise<void>;
  purgeCallPrompt(ctx: Context, target: PromptTarget, now: number): Promise<void>;
  recordCallPromptReceipt(
    ctx: Context,
    fence: PromptFence & { outcome: "accepted" | "unknown" | "retryable" },
    now: number,
  ): Promise<void>;
}>("../../../convex/lib/callNotificationJobs");

type ProviderTicket = {
  environment: "test";
  jobId: string;
  dispatchKey: string;
  ticketId: string;
  expiresAt: number;
  pushTokenRef: string;
};
const { persistCallReceipt } = await vi.importActual<{
  persistCallReceipt(ctx: Context, ticket: ProviderTicket, now: number): Promise<null>;
}>("../../../convex/lib/callNotificationReceipts");

const now = 1000;
const promptExpiry = now + 120_000;
const ids = {
  deletion: "deletion-target",
  chapter: "chapter-target",
  call: "call-target",
  family: "family-target",
  profile: "profile-target",
};
const version = "7f4d83a0-24ec-4d74-b228-30fc5dd6130d";
const siblingVersion = "0c32ca12-b86f-4dff-81f3-8cd908d55b39";
const sha256 = "de".repeat(32);

// The shared fixture resolves indexed fields by property name.
function indexed(fields: Record<string, unknown>, prefix = ""): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([key, value]) => {
      const path = prefix + key;
      return value !== null && typeof value === "object" && !Array.isArray(value)
        ? [[path, value], ...Object.entries(indexed(value as Record<string, unknown>, path + "."))]
        : [[path, value]];
    }),
  );
}

function row(_id: string, fields: Record<string, unknown>): Row {
  return { _id, _creationTime: now, ...indexed(fields) };
}

function promptJob(
  id: string,
  { callId = ids.call, environment = "test" } = {},
  fields: Record<string, unknown> = {},
) {
  return row(id, {
    kind: "CALL_NOTIFICATION",
    schemaVersion: 1,
    payloadVersion: 1,
    version: 3,
    environment,
    idempotencyKey: `call_notification:${callId}:device-${id}`,
    payload: {
      callId,
      deviceId: `device-${id}`,
      deviceVersion: 2,
      authorityRevision: 1,
      expiresAt: promptExpiry,
    },
    status: "CANCELLED",
    priority: 0,
    attempt: 0,
    maxAttempts: 3,
    notBefore: now,
    createdAt: now,
    updatedAt: now,
    ...fields,
  });
}

function pointer(name: string, objectVersion: string | undefined = version) {
  return { objectKey: `replays/test/namespace/${name}`, objectVersion, sha256, sizeBytes: 144 };
}

function write(name: string, pinned = true) {
  return row(`write-${name}`, {
    ...pointer(name),
    ...(pinned ? {} : { objectVersion: undefined }),
    chapterId: ids.chapter,
    environment: "test",
    state: "OPEN",
  });
}

function fixture(overrides: Record<string, Row[]> = {}) {
  const identity = { familyId: ids.family, profileId: ids.profile, environment: "test" };
  const { db, tables, runMutation } = createInvitationFixture({
    chapters: [
      row(ids.chapter, { ...identity, status: "DELETING", version: 2 }),
      row("sibling-chapter", { ...identity, status: "READY", version: 4 }),
    ],
    callSessions: [
      row(ids.call, { ...identity, status: "ENDED", open: false, chapterId: ids.chapter }),
      row("sibling-call", {
        ...identity,
        status: "ENDED",
        open: false,
        chapterId: "sibling-chapter",
      }),
    ],
    chapterDeletionRequests: [
      row(ids.deletion, {
        ...identity,
        chapterId: ids.chapter,
        callId: ids.call,
        requestedByUserId: "adult-target",
        status: "quarantined",
        version: 1,
        updatedAt: now,
      }),
    ],
    ...overrides,
  });
  return { ctx: { db }, tables, db, runMutation };
}

type Fixture = ReturnType<typeof fixture>;

async function scan({ ctx, tables, runMutation }: Fixture, id = ids.deletion) {
  const step = () => tables.chapterPurgeProgress?.find((row) => row.deletionId === id)?.step;
  for (let i = 0; i < 30 && step() !== "wait"; i++) {
    await runMutation(() => reconcilePurge(ctx, id, now));
  }
  expect(step()).toBe("wait");
}

async function reconcileToCompletion({ ctx }: Fixture, id = ids.deletion) {
  for (let i = 0; i < 70; i++) {
    if ((await reconcilePurge(ctx, id, now + i + 1)) === "completed") return;
  }
  throw new Error("Fixture did not reach completion");
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

describe("chapter purge inventory and receipts", () => {
  it("lists only its sandbox and denies production or a misbound chapter", async () => {
    const f = fixture();
    expect(await listReadyPurges(f.ctx)).toEqual([ids.deletion]);
    vi.stubEnv("APP_ENV", "production");
    expect(await listReadyPurges(f.ctx)).toEqual([]);
    expect(await reconcilePurge(f.ctx, ids.deletion, now)).toBeNull();
    vi.stubEnv("APP_ENV", "test");
    f.tables.callSessions[0].chapterId = "sibling-chapter";
    expect(await reconcilePurge(f.ctx, ids.deletion, now)).toBeNull();
    expect(f.tables.chapterPurgeProgress).toBeUndefined();
  });

  it("drains more than one page of pre-capture prompts before their retention deadline", async () => {
    const prompts = [
      promptJob("pending-retry", {}, { status: "RETRY_WAIT", attempt: 1, notBefore: now + 2_000 }),
      promptJob("accepted-receipt", {}, { status: "COMPLETE", dispatch: "accepted" }),
      ...Array.from({ length: 24 }, (_, i) => promptJob(`prompt-${i}`)),
    ];
    const unrelated = [
      promptJob("sibling-prompt", { callId: "sibling-call" }),
      promptJob("development-prompt", { callId: "development-call", environment: "development" }),
      row("privacy-export-job", { kind: "PRIVACY_EXPORT", payload: { requestId: "export" } }),
    ];
    const f = fixture({
      jobs: [...prompts, ...unrelated],
      callNotificationIntents: [row("notification-intent", { callId: ids.call, status: "CLOSED" })],
    });
    const advance = () => f.runMutation(() => reconcilePurge(f.ctx, ids.deletion, now + 1));
    await scan(f);
    expect(await advance()).toBe("purging");
    expect(f.tables.chapterPurgeProgress[0].step).toBe("content");
    for (const remaining of [18, 10, 2, 0]) {
      expect(await advance()).toBe("purging");
      expect(f.tables.jobs).toHaveLength(remaining + unrelated.length);
      expect(f.tables.chapters[0].status).toBe("DELETING");
      expect(f.tables.auditLogs ?? []).toEqual([]);
    }
    await reconcileToCompletion(f);
    expect(f.tables.jobs).toEqual(unrelated);
    expect(f.tables.callNotificationIntents).toEqual([]);
    expect(await advance()).toBe("completed");
    expect(f.tables.auditLogs).toHaveLength(1);
  });

  it("holds completion on a malformed same-call cross-environment binding and retries safely", async () => {
    const prompts = [
      promptJob("scoped-prompt"),
      promptJob("conflicting-prompt", { environment: "development" }),
    ];
    const f = fixture({ jobs: [...prompts] });
    const advance = () => f.runMutation(() => reconcilePurge(f.ctx, ids.deletion, now + 1));
    await scan(f);
    expect(await advance()).toBe("purging");
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await advance()).toBe("partial");
      expect(f.tables.jobs).toEqual(prompts);
      expect(f.tables.callSessions[0]._id).toBe(ids.call);
      expect(f.tables.chapters[0].status).toBe("DELETING");
      expect(f.tables.auditLogs ?? []).toEqual([]);
    }
    await f.db.delete(prompts[1]._id);
    await reconcileToCompletion(f);
    expect(f.tables.jobs).toEqual([]);
    expect(f.tables.auditLogs).toHaveLength(1);
  });

  it("rechecks for residual prompts and fences late dispatch, receipt and scheduled retries", async () => {
    const lease = {
      workerId: "synthetic_worker",
      expiresAt: now + 10_000,
      heartbeatAt: now,
      phase: "publishing",
    };
    const prepared = promptJob(
      "prepared-prompt",
      {},
      { status: "CLAIMED", dispatch: "prepared", lease },
    );
    const authorized = promptJob(
      "authorized-prompt",
      {},
      { status: "CLAIMED", dispatch: "authorized", lease },
    );
    const f = fixture({ jobs: [prepared] });
    const advance = (at: number) => f.runMutation(() => reconcilePurge(f.ctx, ids.deletion, at));
    await scan(f);
    expect(await advance(now + 1)).toBe("purging");
    expect(await advance(now + 2)).toBe("purging");
    expect(f.tables.jobs).toEqual([]);
    const dispatchFence = { jobId: prepared._id, version: 3, workerId: lease.workerId };
    expect(await authorizeCallPromptDispatch(f.ctx, dispatchFence, now + 3)).toBeNull();

    // Inject a residual after the first drain to exercise the final absence check.
    const { _id, _creationTime, ...authorizedFields } = authorized;
    const jobId = await f.db.insert("jobs", authorizedFields);
    expect(await advance(now + 4)).toBe("purging");
    expect(f.tables.jobs).toEqual([]);
    const receiptFence = { jobId, version: 3, workerId: lease.workerId };
    for (const outcome of ["accepted", "unknown", "retryable"] as const) {
      await f.runMutation(() =>
        recordCallPromptReceipt(f.ctx, { ...receiptFence, outcome }, now + 5),
      );
    }
    await f.runMutation(() => maintainCallPrompt(f.ctx, { jobId }, now + 10_000));
    expect(await advance(now + 10_001)).toBe("completed");
    await f.runMutation(() => purgeCallPrompt(f.ctx, { jobId }, promptExpiry + 60_000));
    expect(f.tables.jobs).toEqual([]);
    expect(await advance(promptExpiry + 60_001)).toBe("completed");
    expect(f.tables.auditLogs).toHaveLength(1);
  });

  it("drains provider receipt pages before completion and preserves unrelated receipts", async () => {
    const receipt = (id: string, fields: Record<string, unknown> = {}) =>
      row(id, {
        callId: ids.call,
        chapterId: ids.chapter,
        environment: "test",
        expiresAt: now + 24 * 60 * 60_000,
        ...fields,
      });
    const sibling = receipt("sibling-provider-receipt", {
      callId: "sibling-call",
      chapterId: "sibling-chapter",
    });
    const foreign = receipt("development-provider-receipt", {
      environment: "development",
      callId: "development-call",
      chapterId: "development-chapter",
    });
    const f = fixture({
      callNotificationReceipts: [
        ...Array.from({ length: 17 }, (_, index) => receipt(`provider-receipt-${index}`)),
        sibling,
        foreign,
      ],
    });
    const advance = () => f.runMutation(() => reconcilePurge(f.ctx, ids.deletion, now + 1));
    await scan(f);
    expect(await advance()).toBe("purging");
    for (const remaining of [9, 1, 0]) {
      expect(await advance()).toBe("purging");
      expect(f.tables.callNotificationReceipts).toHaveLength(remaining + 2);
      expect(f.tables.chapters[0].status).toBe("DELETING");
    }
    // A residual found on the next pass must be erased before marking deletion complete.
    const { _id, _creationTime, ...residual } = receipt("residual");
    await f.db.insert("callNotificationReceipts", residual);
    expect(await advance()).toBe("purging");
    expect(f.tables.callNotificationReceipts).toEqual([sibling, foreign]);
    await reconcileToCompletion(f);
    expect(f.tables.callNotificationReceipts).toEqual([sibling, foreign]);
    expect(f.tables.auditLogs).toHaveLength(1);
  });

  it("denies a matching late provider ticket through quarantine and after purge", async () => {
    const { payload, ...fields } = promptJob("authorized-provider-prompt");
    const pushTokenRef = `pushref_${"0".repeat(32)}`;
    const job = row(fields._id, {
      ...fields,
      status: "CLAIMED",
      dispatch: "authorized",
      lease: { phase: "publishing" },
      payload: { ...(payload as Record<string, unknown>), pushTokenRef },
    });
    const f = fixture({ jobs: [job] });
    await f.db.patch(ids.call, { expiresAt: promptExpiry });
    const ticket = {
      environment: "test" as const,
      jobId: job._id,
      dispatchKey: String(job.idempotencyKey),
      expiresAt: promptExpiry,
      ticketId: "00000000-0000-4000-8000-000000000001",
      pushTokenRef,
    };

    await expect(
      f.runMutation(() => persistCallReceipt(f.ctx, ticket, now)),
    ).rejects.toHaveProperty("data.code", "call_notification_receipt_denied");
    await scan(f);
    await reconcileToCompletion(f);
    await expect(
      f.runMutation(() => persistCallReceipt(f.ctx, ticket, now + 10_000)),
    ).rejects.toHaveProperty("data.code", "call_notification_receipt_denied");
    expect(f.tables.callNotificationReceipts).toBeUndefined();
    expect(f.tables.jobs).toEqual([]);
  });

  it.each([
    { schemaVersion: 1, inventory: "warm" },
    { schemaVersion: 2, inventory: "warm" },
    { schemaVersion: 2, inventory: "cold" },
    { schemaVersion: 2, inventory: "invalid size" },
  ])(
    "purges a v$schemaVersion publication and revises $inventory inventory only on erasure",
    async ({ schemaVersion, inventory }) => {
      // The exact size is valid for purge receipts but exceeds the Vault thumbnail limit.
      const thumbnail =
        schemaVersion === 2
          ? {
              ...pointer("thumbnail.jpg"),
              sizeBytes: inventory === "invalid size" ? maxCompositionThumbnailBytes + 1 : 144,
            }
          : undefined;
      const names = ["replay.mp4", "captions.vtt", ...(thumbnail ? ["thumbnail.jpg"] : [])];
      const siblingBytes = 288;
      const targetInventory = row("inventory-target", {
        schemaVersion: 1,
        familyId: ids.family,
        environment: "test",
        generation: 3,
        snapshot: {
          generation: 3,
          usedBytes: siblingBytes + 144 * names.length,
          calculatedAt: now,
        },
      });
      const otherInventory = row("inventory-other", {
        schemaVersion: 1,
        familyId: "other-family",
        environment: "test",
        generation: 9,
        snapshot: { generation: 9, usedBytes: 600, calculatedAt: now },
      });
      const f = fixture({
        chapterCompositionWrites: names.map((name) => ({
          ...write(name),
          ...(name === "thumbnail.jpg" && thumbnail),
        })),
        chapterReplayPublications: [
          row("publication", {
            schemaVersion,
            chapterId: ids.chapter,
            callId: ids.call,
            environment: "test",
            familyId: ids.family,
            profileId: ids.profile,
            video: pointer("replay.mp4"),
            captions: pointer("captions.vtt"),
            ...(thumbnail ? { thumbnail } : {}),
          }),
          row("sibling-publication", {
            schemaVersion: 1,
            chapterId: "sibling-chapter",
            familyId: ids.family,
            video: pointer("sibling.mp4"),
            captions: pointer("sibling.vtt"),
            environment: "test",
          }),
        ],
        chapterPlaybackGrants: [
          row("grant-target", { chapterId: ids.chapter }),
          row("grant-sibling", { chapterId: "sibling-chapter" }),
        ],
        chapterSetupEvents: [
          row("ledger-target", { chapterId: ids.chapter, payload: "synthetic" }),
        ],
        chapterCreditLedger: [row("credit-target", { chapterId: ids.chapter })],
        vaultInventories: [otherInventory, ...(inventory === "cold" ? [] : [targetInventory])],
      });
      const currentInventory = () =>
        f.tables.vaultInventories.find((r) => r.familyId === ids.family);
      const before = structuredClone(currentInventory());
      await scan(f);
      expect(f.tables.chapterPurgeTargets).toHaveLength(names.length);
      expect(currentInventory()).toEqual(before);
      for (const name of names) {
        const claim = await claimPurge(f.ctx, ids.deletion, false, now);
        expect(claim?.target).toMatchObject({
          kind: "object",
          key: pointer(name).objectKey,
          versionId: version,
        });
        const fence = claim!.fence;
        expect(await commitPurge(f.ctx, fence, "deleted", now)).toBe("stale");
        expect(await authorizePurge(f.ctx, fence, siblingVersion, now)).toBe(false);
        expect(await authorizePurge(f.ctx, fence, version, now)).toBe(true);
        expect(await commitPurge(f.ctx, fence, "deleted", now)).toBe("committed");
        expect(await commitPurge(f.ctx, fence, "deleted", now + 1)).toBe("duplicate");
        expect(await commitPurge(f.ctx, fence, "absent", now + 1)).toBe("stale");
        expect(await reconcilePurge(f.ctx, ids.deletion, now + 2)).toBe("purging");
        expect(currentInventory()).toEqual(before);
        expect(f.tables.chapterReplayPublications).toHaveLength(2);
      }
      // Playback grants and setup events precede publications in the erasure order.
      for (const time of [now + 3, now + 4]) {
        expect(await reconcilePurge(f.ctx, ids.deletion, time)).toBe("purging");
        expect(currentInventory()).toEqual(before);
        expect(f.tables.chapterReplayPublications).toHaveLength(2);
      }
      const erasedAt = now + 5;
      const clock = vi.spyOn(Date, "now").mockReturnValue(erasedAt);
      try {
        expect(
          await f.runMutation(() => reconcile._handler(f.ctx, { deletionId: ids.deletion })),
        ).toBe("purging");
      } finally {
        clock.mockRestore();
      }
      expect(f.tables.chapterReplayPublications.map(({ _id }) => _id)).toEqual([
        "sibling-publication",
      ]);
      expect(currentInventory()).toMatchObject({
        schemaVersion: 1,
        familyId: ids.family,
        environment: "test",
        generation: inventory === "cold" ? 1 : 4,
      });
      expect(currentInventory()?.snapshot).toEqual(
        inventory === "warm"
          ? { generation: 4, usedBytes: siblingBytes, calculatedAt: erasedAt }
          : undefined,
      );
      const after = structuredClone(currentInventory());
      await reconcileToCompletion(f);
      expect(await listReadyPurges(f.ctx)).toEqual([]);
      expect(f.tables.chapters.map(({ status }) => status)).toEqual(["DELETED", "READY"]);
      expect(f.tables.callSessions.map(({ _id }) => _id)).toEqual(["sibling-call"]);
      expect(f.tables.chapterPlaybackGrants.map(({ _id }) => _id)).toEqual(["grant-sibling"]);
      expect(f.tables.chapterSetupEvents).toEqual([]);
      expect(f.tables.chapterCreditLedger).toHaveLength(1);
      expect(f.tables.chapterPurgeTargets).toHaveLength(names.length);
      expect(
        f.tables.chapterPurgeTargets.every((target) => !target.object && !target.capture),
      ).toBe(true);
      expect(f.tables.auditLogs).toHaveLength(1);
      expect(await reconcilePurge(f.ctx, ids.deletion, now + 80)).toBe("completed");
      expect(f.tables.auditLogs).toHaveLength(1);
      expect(currentInventory()).toEqual(after);
      expect(f.tables.vaultInventories.find((r) => r.familyId === "other-family")).toEqual(
        otherInventory,
      );
    },
  );

  it.each(["stagingReceipt", "finalObjects"] as const)(
    "keeps a %s thumbnail partial without a matching write and rescans after recovery",
    async (field) => {
      const legacy = { video: pointer("replay.mp4"), captions: pointer("captions.vtt") };
      const name = "thumbnail.jpg";
      const f = fixture({
        chapterCompositionWrites: [write("replay.mp4"), write("captions.vtt")],
        chapterCompositionOutbox: [
          row("legacy", { chapterId: ids.chapter, status: "FAILED", [field]: legacy }),
          row("with-thumbnail", {
            chapterId: ids.chapter,
            status: "FAILED",
            [field]: { ...legacy, thumbnail: pointer(name) },
          }),
        ],
      });
      await scan(f);
      expect(f.tables.chapterPurgeProgress[0].hold).toBe("object_ownership");
      expect(f.tables.chapterPurgeTargets).toHaveLength(2);
      for (const resource of ["replay.mp4", "captions.vtt"]) {
        const claim = await claimPurge(f.ctx, ids.deletion, false, now);
        expect(claim?.target).toMatchObject({ key: pointer(resource).objectKey });
        expect(await authorizePurge(f.ctx, claim!.fence, version, now)).toBe(true);
        expect(await commitPurge(f.ctx, claim!.fence, "deleted", now)).toBe("committed");
      }
      expect(await reconcilePurge(f.ctx, ids.deletion, now)).toBe("partial");
      const writeId = await f.db.insert("chapterCompositionWrites", {
        ...write(name),
        objectVersion: siblingVersion,
      });
      await scan(f);
      expect(f.tables.chapterPurgeProgress[0].hold).toBe("object_ownership");
      const unrelatedVersion = await claimPurge(f.ctx, ids.deletion, false, now);
      expect(unrelatedVersion?.target).toMatchObject({ versionId: siblingVersion });
      expect(await authorizePurge(f.ctx, unrelatedVersion!.fence, version, now)).toBe(false);
      expect(await authorizePurge(f.ctx, unrelatedVersion!.fence, siblingVersion, now)).toBe(true);
      expect(await commitPurge(f.ctx, unrelatedVersion!.fence, "deleted", now)).toBe("committed");
      expect(await reconcilePurge(f.ctx, ids.deletion, now)).toBe("partial");

      await f.db.patch(writeId, { objectVersion: version });
      await scan(f);
      expect(f.tables.chapterPurgeProgress[0].hold).toBeUndefined();
      const recovered = await claimPurge(f.ctx, ids.deletion, false, now);
      expect(recovered?.target).toMatchObject({ key: pointer(name).objectKey, versionId: version });
      expect(await authorizePurge(f.ctx, recovered!.fence, version, now)).toBe(true);
      expect(await commitPurge(f.ctx, recovered!.fence, "deleted", now)).toBe("committed");
      await reconcileToCompletion(f);
    },
  );

  it.each(["shared.mp4", "thumbnail.jpg"])(
    "retains a shared %s until its last publication is quarantined",
    async (name) => {
      const thumbnail = name === "thumbnail.jpg" ? pointer(name) : undefined;
      const f = fixture({
        chapterCompositionWrites: [write(name)],
        chapterReplayPublications: [
          row("shared-publication", {
            schemaVersion: thumbnail ? 2 : 1,
            chapterId: "sibling-chapter",
            callId: "sibling-call",
            familyId: ids.family,
            profileId: ids.profile,
            environment: "test",
            video: pointer(thumbnail ? "sibling.mp4" : name),
            captions: pointer("sibling.vtt"),
            ...(thumbnail ? { thumbnail } : {}),
          }),
        ],
      });
      await scan(f);
      expect(f.tables.chapterPurgeTargets[0]).toMatchObject({ state: "done", result: "shared" });
      expect(await claimPurge(f.ctx, ids.deletion, false, now)).toBeNull();
      await reconcileToCompletion(f);
      expect(f.tables.chapterReplayPublications).toHaveLength(1);
      expect(f.tables.chapterCompositionWrites).toEqual([]);
      const deletionId = await f.db.insert("chapterDeletionRequests", {
        ...f.tables.chapterDeletionRequests[0],
        chapterId: "sibling-chapter",
        callId: "sibling-call",
        status: "quarantined",
      });
      await f.db.patch("sibling-chapter", { status: "DELETING" });
      await scan(f, deletionId);
      for (const resource of thumbnail
        ? ["sibling.mp4", "sibling.vtt", name]
        : [name, "sibling.vtt"]) {
        const claim = await claimPurge(f.ctx, deletionId, false, now);
        expect(claim?.target).toMatchObject({
          key: pointer(resource).objectKey,
          versionId: version,
        });
        expect(await authorizePurge(f.ctx, claim!.fence, version, now)).toBe(true);
        expect(await commitPurge(f.ctx, claim!.fence, "deleted", now)).toBe("committed");
      }
      await reconcileToCompletion(f, deletionId);
      expect(f.tables.chapterReplayPublications).toEqual([]);
    },
  );

  it("claims the last quarantined reference even after the original write metadata is gone", async () => {
    const f = fixture({
      chapterReplayPublications: [
        row("last-publication", {
          chapterId: ids.chapter,
          callId: ids.call,
          familyId: ids.family,
          profileId: ids.profile,
          environment: "test",
          video: pointer("shared.mp4"),
          captions: pointer("captions.vtt"),
        }),
        row("older-publication", {
          chapterId: "sibling-chapter",
          environment: "test",
          video: pointer("shared.mp4"),
          captions: pointer("sibling.vtt"),
        }),
      ],
    });
    f.tables.chapters[1].status = "DELETING";
    await scan(f);
    const claim = await claimPurge(f.ctx, ids.deletion, false, now);
    expect(claim?.target).toMatchObject({
      key: pointer("shared.mp4").objectKey,
      versionId: version,
    });
    expect(await authorizePurge(f.ctx, claim!.fence, version, now)).toBe(true);
    expect(await commitPurge(f.ctx, claim!.fence, "deleted", now)).toBe("committed");
  });

  it("reconciles both quarantines racing on one immutable version with one removal and two receipts", async () => {
    const f = fixture({
      chapterCompositionWrites: [write("shared.mp4")],
      chapterReplayPublications: [ids.chapter, "sibling-chapter"].map((chapterId, index) =>
        row(`publication-${index}`, {
          chapterId,
          callId: index ? "sibling-call" : ids.call,
          familyId: ids.family,
          profileId: ids.profile,
          environment: "test",
          video: pointer("shared.mp4"),
          captions: pointer(`chapter-${index}.vtt`),
        }),
      ),
    });
    const siblingDeletion = await f.db.insert("chapterDeletionRequests", {
      ...f.tables.chapterDeletionRequests[0],
      chapterId: "sibling-chapter",
      callId: "sibling-call",
    });
    await f.db.patch("sibling-chapter", { status: "DELETING" });
    await Promise.all([scan(f), scan(f, siblingDeletion)]);
    const deletions = [ids.deletion, siblingDeletion];
    const claims = await Promise.all(
      deletions.map((id) => f.runMutation(() => claimPurge(f.ctx, id, false, now))),
    );

    // The immutable storage operation is serialized per key. Reconciliation is
    // authorized for the same exact version even for a worker arriving after removal.
    const sharedKey = pointer("shared.mp4").objectKey;
    const visible = new Map([[sharedKey, version]]);
    const outcomes: ChapterPurgeOutcome[] = [];
    for (const claim of claims) {
      expect(claim?.target).toMatchObject({ key: sharedKey, versionId: version });
      expect(await authorizePurge(f.ctx, claim!.fence, version, now)).toBe(true);
      const removed = visible.get(sharedKey) === version && visible.delete(sharedKey);
      const outcome = removed ? "deleted" : "absent";
      outcomes.push(outcome);
      expect(await commitPurge(f.ctx, claim!.fence, outcome, now)).toBe("committed");
      expect(await commitPurge(f.ctx, claim!.fence, outcome, now)).toBe("duplicate");
    }
    expect(outcomes).toEqual(["deleted", "absent"]);
    for (const [index, id] of deletions.entries()) {
      const claim = await claimPurge(f.ctx, id, false, now);
      expect(claim?.target).toMatchObject({ key: pointer(`chapter-${index}.vtt`).objectKey });
      expect(await authorizePurge(f.ctx, claim!.fence, version, now)).toBe(true);
      expect(await commitPurge(f.ctx, claim!.fence, "deleted", now)).toBe("committed");
      await reconcileToCompletion(f, id);
    }
    expect(f.tables.chapters.map(({ status }) => status)).toEqual(["DELETED", "DELETED"]);
  });

  it.each([version, siblingVersion])(
    "denies a late sibling thumbnail reference at version %s",
    async (foreignVersion) => {
      const f = fixture({ chapterCompositionWrites: [write("thumbnail.jpg")] });
      await scan(f);
      const claim = await claimPurge(f.ctx, ids.deletion, false, now);
      await f.db.insert(
        "chapterReplayPublications",
        indexed({
          schemaVersion: 2,
          chapterId: "sibling-chapter",
          environment: "test",
          video: pointer("sibling.mp4"),
          captions: pointer("sibling.vtt"),
          thumbnail: pointer("thumbnail.jpg", foreignVersion),
        }),
      );
      expect(await authorizePurge(f.ctx, claim!.fence, version, now + 1)).toBe(false);
      expect(await commitPurge(f.ctx, claim!.fence, "absent", now + 1)).toBe("stale");
    },
  );

  it("reclaims an expired thumbnail claim and fences stale outcomes and heartbeats", async () => {
    const f = fixture({ chapterCompositionWrites: [write("thumbnail.jpg")] });
    await scan(f);
    const first = await claimPurge(f.ctx, ids.deletion, false, now);
    expect(await claimPurge(f.ctx, ids.deletion, false, now + 1)).toBeNull();
    for (const elapsed of [59_999, 119_998, 179_997, 239_996, 299_995]) {
      expect(await heartbeatPurge(f.ctx, first!.fence, now + elapsed)).toBe(true);
    }
    expect(await heartbeatPurge(f.ctx, first!.fence, now + 300_000)).toBe(false);
    const second = await claimPurge(f.ctx, ids.deletion, false, now + 300_000);
    expect(second!.fence).toMatchObject({ targetId: first!.fence.targetId, attempt: 2 });
    expect(await authorizePurge(f.ctx, first!.fence, version, now + 300_001)).toBe(false);
    expect(await commitPurge(f.ctx, first!.fence, "deleted", now + 300_001)).toBe("stale");
    expect(await authorizePurge(f.ctx, second!.fence, version, now + 300_001)).toBe(true);
    expect(await commitPurge(f.ctx, second!.fence, "absent", now + 300_001)).toBe("committed");
  });

  it("pages historical write intents, including reservations without a version", async () => {
    const f = fixture({
      chapterCompositionWrites: Array.from({ length: 20 }, (_, i) =>
        i === 0 ? write("thumbnail.jpg", false) : write(`stage-${i}.mp4`),
      ),
    });
    await scan(f);
    expect(f.tables.chapterPurgeTargets).toHaveLength(20);
    const claim = await claimPurge(f.ctx, ids.deletion, false, now);
    expect(claim!.target).toMatchObject({
      key: pointer("thumbnail.jpg").objectKey,
      versionId: null,
    });
    expect(await authorizePurge(f.ctx, claim!.fence, version, now)).toBe(true);
    expect(await authorizePurge(f.ctx, claim!.fence, siblingVersion, now)).toBe(false);
    expect(await commitPurge(f.ctx, claim!.fence, "deleted", now)).toBe("committed");
    expect(f.tables.chapterPurgeTargets.filter(({ state }) => state === "open")).toHaveLength(19);
  });

  it("holds an upstream segment with no exact locator before or after an independent local receipt", async () => {
    const f = fixture({
      chapterCompositionWrites: [write("independent.mp4")],
      chapterSegments: [
        row("unknown-segment", {
          chapter: { chapterId: ids.chapter, callId: ids.call, environment: "test" },
          startDispatched: true,
          open: false,
          observation: { phase: "stopped", objectKey: null },
        }),
      ],
    });
    await scan(f);
    const local = await claimPurge(f.ctx, ids.deletion, false, now);
    expect(await authorizePurge(f.ctx, local!.fence, version, now)).toBe(true);
    expect(await commitPurge(f.ctx, local!.fence, "deleted", now)).toBe("committed");
    expect(await reconcilePurge(f.ctx, ids.deletion, now + 1)).toBe("partial");
    expect(f.tables.chapterSegments).toHaveLength(1);
    expect(f.tables.chapters[0].status).toBe("DELETING");
  });

  it.each([
    { chapterRoomName: "other-room", roomSid: "room-sid", handoffId: "handoff" },
    { chapterRoomName: "chapter-room", roomSid: "stale-sid", handoffId: "handoff" },
    { chapterRoomName: "chapter-room", roomSid: "room-sid", handoffId: "other-handoff" },
  ])("holds finalization on mismatched shutdown evidence %j", async (binding) => {
    const f = fixture({
      chapterRecordings: [
        row("recording", {
          chapterId: ids.chapter,
          callId: ids.call,
          phase: "stopped",
          revocation: { status: "confirmed" },
          binding: {
            chapterRoomName: "chapter-room",
            roomSid: "room-sid",
            chapterId: ids.chapter,
            callId: ids.call,
            environment: "test",
          },
        }),
      ],
      chapterMedia: [
        row("media", {
          chapterId: ids.chapter,
          callId: ids.call,
          chapterRoomName: "chapter-room",
          handoffId: "handoff",
          environment: "test",
        }),
      ],
      chapterShutdownIntents: [
        row("shutdown", {
          ...binding,
          chapterId: ids.chapter,
          callId: ids.call,
          status: "COMPLETED",
          environment: "test",
          roomAbsentConfirmedAt: now,
        }),
      ],
    });
    await scan(f);
    expect(await reconcilePurge(f.ctx, ids.deletion, now + 1)).toBe("partial");
    expect(f.tables.chapterRecordings).toHaveLength(1);
    await f.db.patch("shutdown", {
      chapterRoomName: "chapter-room",
      roomSid: "room-sid",
      handoffId: "handoff",
    });
    await reconcileToCompletion(f);
    expect(f.tables.chapterRecordings).toEqual([]);
  });

  it("claims synthetic spool closure independently and excludes it when the worker lacks the adapter", async () => {
    const key = "chapter-egress/v1/test/child-video/synthetic-EG_x.mp4";
    const f = fixture({
      chapterCaptureIntents: [
        row("capture-intent", {
          chapterId: ids.chapter,
          recordingId: "recording",
          segmentId: "segment",
          writeUntil: now,
          manifest: {
            chapterId: ids.chapter,
            callId: ids.call,
            familyId: ids.family,
            environment: "test",
            recordingId: "recording",
            segmentId: "segment",
            objectKey: key,
            egressId: "EG_x",
            expectation: { sha256, sizeBytes: 300 },
          },
        }),
      ],
    });
    await scan(f);
    const local = await claimPurge(f.ctx, ids.deletion, false, now);
    expect(local!.target).toMatchObject({ kind: "object", key, versionId: null });
    expect(await authorizePurge(f.ctx, local!.fence, null, now)).toBe(true);
    expect(await commitPurge(f.ctx, local!.fence, "absent", now)).toBe("committed");
    expect(await claimPurge(f.ctx, ids.deletion, false, now)).toBeNull();
    const probe = await claimPurge(f.ctx, ids.deletion, true, now);
    expect(probe?.target).toMatchObject({ kind: "capture_probe", key, sha256 });
    expect(await authorizePurge(f.ctx, probe!.fence, null, now)).toBe(false);
    expect(await commitPurge(f.ctx, probe!.fence, "provider_final", now, sha256)).toBe("committed");
    const upstream = await claimPurge(f.ctx, ids.deletion, true, now);
    expect(upstream!.target).toMatchObject({
      kind: "capture",
      key,
      recordingId: "recording",
      segmentId: "segment",
    });
    expect(await commitPurge(f.ctx, upstream!.fence, "deleted", now)).toBe("stale");
    expect(await authorizePurge(f.ctx, upstream!.fence, null, now)).toBe(true);
    expect(await commitPurge(f.ctx, upstream!.fence, "deleted", now)).toBe("committed");
    await reconcileToCompletion(f);
    expect(f.tables.chapterCaptureIntents).toEqual([]);
  });
});
