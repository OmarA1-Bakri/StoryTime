import { describe, expect, it } from "vitest";
import {
  buildChapterManifest,
  validateChapterManifest,
  type ClosedChapterManifestSource,
} from "./chapterManifest";
import type { VerifiedChapterInput } from "./chapterRetention";

const scope = {
  environment: "test",
  familyId: "family",
  chapterId: "chapter",
  callId: "call",
  recordingId: "recording",
} as const;
const startedAt = 1_000_000;
const sha256 = "a".repeat(64);

function receipt(
  role: "remote" | "child",
  source: "camera" | "microphone",
  offsetMs = 0,
  durationMs = 1_000,
): VerifiedChapterInput {
  const id = [role, source, offsetMs].join("-");
  return {
    schemaVersion: 1,
    binding: {
      ...scope,
      role,
      source,
      segmentId: id,
      trackSid: "track-" + id,
      egressId: "egress-" + id,
      objectKey: "private/" + id,
      objectVersion: "v1",
      generation: 1,
      offsetMs,
    },
    evidence: {
      schemaVersion: 1,
      status: "verified",
      kind: source === "camera" ? "video" : "audio",
      codec: source === "camera" ? "h264" : "aac",
      streamCount: 1,
      container: "mov,mp4,m4a,3gp,3g2,mj2",
      timebase: "1/48000",
      durationMs,
      expectedDurationMs: durationMs,
      durationToleranceMs: 0,
      sha256,
      sizeBytes: 100,
      decoded: true,
      scratchRemoved: true,
    },
  };
}

type Source = ClosedChapterManifestSource;
type Event = Source["ledger"]["events"][number];

function event(
  sequence: number,
  kind: Event["kind"],
  offsetMs: number,
  extra: Partial<Event> = {},
): Event {
  return {
    schemaVersion: 1,
    callId: scope.callId,
    chapterId: scope.chapterId,
    setupId: "setup",
    role: "remote",
    sequence,
    kind,
    authorityRevision: 1,
    chapterVersion: sequence <= 5 ? 2 : sequence === 6 ? 3 : 4,
    callVersion: 2,
    batonVersion: sequence < 7 ? 0 : sequence - 6,
    occurredAt: startedAt + offsetMs,
    recordingOffsetMs: offsetMs,
    ...extra,
  };
}

function withSegments(source: Source, receipts: VerifiedChapterInput[]): Source {
  return {
    ...source,
    verifiedSegments: receipts,
    expectedSegments: receipts.map(({ binding, evidence }) => ({
      binding,
      sha256: evidence.sha256,
      sizeBytes: evidence.sizeBytes,
    })),
  };
}

function fixture() {
  const verifiedSegments = [
    receipt("remote", "microphone"),
    receipt("remote", "camera", 10, 340),
    receipt("remote", "camera", 400, 590),
    receipt("child", "microphone"),
    receipt("child", "camera"),
  ];
  const categories = ["character", "setting", "problem", "tone", "visualFormat"] as const;
  const events = [
    ...categories.map((category, index) =>
      event(index + 1, "seed_choice", index, {
        category,
        optionId: category + "-option",
        role: index % 2 ? "remote" : "child",
      }),
    ),
    event(6, "seed_lock", 10),
    event(7, "baton_open", 10),
    event(8, "turn_started", 100, { turnId: "turn" }),
    event(9, "turn_submitted", 200, { turnId: "turn" }),
    event(10, "scene_fallback", 400, { turnId: "turn", sceneVersion: 1 }),
    event(11, "baton_passed", 400, { turnId: "turn", batonVersion: 4 }),
    event(12, "baton_open", 400, { turnId: "child-turn", role: "child", batonVersion: 4 }),
    ...normalStop(13, 900, 5, 4, "child-turn", "child"),
  ];
  const asset = {
    ...scope,
    schemaVersion: 1,
    approval: "verified_private_approved",
    sceneVersion: 1,
    turnId: "turn",
    objectVersion: "version",
    sizeBytes: 50,
    sha256,
  } as const;
  const source = {
    scope,
    chapter: { status: "STOPPED", retention: "retained", version: 6 },
    recording: { phase: "stopped", version: 3, startedAt, stoppedAt: startedAt + 1000 },
    attempt: { id: "attempt", manifestVersion: 1 },
    ledger: { setupId: "setup", authorityRevision: 1, closedSequence: events.length, events },
    expectedSegments: verifiedSegments.map(({ binding, evidence }) => ({
      binding,
      sha256: evidence.sha256,
      sizeBytes: evidence.sizeBytes,
    })),
    verifiedSegments,
    assets: [
      {
        ...asset,
        kind: "scene",
        format: "image/png",
        assetId: "image",
        objectKey: "private/story.png",
      },
      {
        ...asset,
        kind: "captions",
        format: "text/vtt",
        assetId: "caption",
        objectKey: "private/story.vtt",
        speaker: "remote",
        interval: { startMs: 500, endMs: 800 },
      },
    ] as const,
  } satisfies Source;
  return source;
}

function normalStop(
  sequence: number,
  offsetMs: number,
  batonVersion: number,
  chapterVersion: number,
  turnId: string,
  role: Event["role"],
): Event[] {
  const stamp = { batonVersion, chapterVersion, turnId, role, reason: "closed" } as const;
  return [
    event(sequence, "turn_cancelled", offsetMs, stamp),
    event(sequence + 1, "baton_locked", offsetMs, stamp),
  ];
}

function withEvents(source: Source, events: readonly Event[]): Source {
  return { ...source, ledger: { ...source.ledger, closedSequence: events.length, events } };
}

function built(source: Source) {
  const result = buildChapterManifest(source);
  if (result.status === "rejected") throw new Error(result.code);
  return result.manifest;
}

describe("chapter manifest", () => {
  it("is deterministic across input permutations and exposes all reconnect gaps", () => {
    const source = fixture();
    const first = built(source);
    const second = built({
      ...source,
      expectedSegments: [...source.expectedSegments].reverse(),
      verifiedSegments: [...source.verifiedSegments].reverse(),
      assets: [...source.assets].reverse(),
      ledger: { ...source.ledger, events: [...source.ledger.events].reverse() },
    });
    expect(first).toStrictEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(first.streams.map(({ role, source }) => [role, source])).toEqual([
      ["remote", "microphone"],
      ["remote", "camera"],
      ["child", "microphone"],
      ["child", "camera"],
    ]);
    expect(first.streams[1]?.gaps).toEqual([
      { startMs: 0, endMs: 10 },
      { startMs: 350, endMs: 400 },
      { startMs: 990, endMs: 1000 },
    ]);
    expect(first.scenes[0]).toMatchObject({
      interval: { startMs: 400, endMs: 1000 },
      captions: { speaker: "remote", interval: { startMs: 500, endMs: 800 } },
    });
    expect(first.render).toMatchObject({
      width: 1280,
      height: 720,
      videoCodec: "h264",
      audioCodec: "aac",
    });
    expect(Object.isFrozen(first.streams[1]?.gaps[0])).toBe(true);
  });

  it("changes the digest and private output destination on a new attempt or manifest version", () => {
    const source = fixture();
    const first = built(source);
    for (const attempt of [
      { id: "new-attempt", manifestVersion: 1 },
      { id: "attempt", manifestVersion: 2 },
    ]) {
      const replacement = built({ ...source, attempt });
      expect(replacement.sha256).not.toBe(first.sha256);
      expect(replacement.output.videoKey).not.toBe(first.output.videoKey);
      expect(replacement.output.thumbnailKey).not.toBe(first.output.thumbnailKey);
      expect(validateChapterManifest(first, { ...source, attempt })).toBe(false);
    }
  });

  it("reserves a sibling thumbnail destination and rejects an input with that key", () => {
    const source = fixture();
    const { videoKey, thumbnailKey } = built(source).output;
    expect(thumbnailKey).toBe(videoKey.replace(/replay\.mp4$/, "thumbnail.jpg"));
    expect(
      buildChapterManifest({
        ...source,
        assets: source.assets.map((asset) =>
          asset.kind === "scene" ? { ...asset, objectKey: thumbnailKey } : asset,
        ),
      }),
    ).toEqual({ status: "rejected", code: "asset_conflict" });
  });

  it("accepts the persisted JSON shape and rejects tampering even with a recomputed hash", () => {
    const source = fixture();
    const manifest = built(source);
    const restored: unknown = JSON.parse(JSON.stringify(manifest));
    expect(validateChapterManifest(restored, source)).toBe(true);
    expect(validateChapterManifest({ ...manifest, sha256: "b".repeat(64) }, source)).toBe(false);
    expect(validateChapterManifest({ ...manifest, surprise: true }, source)).toBe(false);
    const other = built({
      ...source,
      assets: source.assets.map((asset) => ({ ...asset, sha256: "c".repeat(64) })),
    });
    expect(validateChapterManifest(other, source)).toBe(false);
  });

  it.each([
    "invalid_receipt",
    "missing_receipt",
    "wrong_scope",
    "stale_generation",
    "changed_offset",
    "changed_object_version",
    "changed_checksum",
    "changed_size",
    "duplicate_receipt",
  ] as const)("rejects segment evidence with %s", (failure) => {
    const source = fixture();
    const [first, ...rest] = source.verifiedSegments;
    if (!first) throw new Error("Missing fixture receipt");
    const replacement = {
      invalid_receipt: [{ ...first, schemaVersion: 2 }, ...rest],
      missing_receipt: rest,
      wrong_scope: [{ ...first, binding: { ...first.binding, familyId: "other" } }, ...rest],
      stale_generation: [{ ...first, binding: { ...first.binding, generation: 2 } }, ...rest],
      changed_offset: [{ ...first, binding: { ...first.binding, offsetMs: 1 } }, ...rest],
      changed_object_version: [
        { ...first, binding: { ...first.binding, objectVersion: "v2" } },
        ...rest,
      ],
      changed_checksum: [
        { ...first, evidence: { ...first.evidence, sha256: "b".repeat(64) } },
        ...rest,
      ],
      changed_size: [{ ...first, evidence: { ...first.evidence, sizeBytes: 99 } }, ...rest],
      duplicate_receipt: [first, first, ...rest.slice(1)],
    }[failure];
    expect(buildChapterManifest({ ...source, verifiedSegments: replacement })).toEqual({
      status: "rejected",
      code: "segment_conflict",
    });
  });

  it("holds an unresolved egress segment even when all four streams have other verified inputs", () => {
    const source = fixture();
    expect(
      buildChapterManifest({
        ...source,
        expectedSegments: [...source.expectedSegments, { binding: null, segmentId: "unresolved" }],
      }),
    ).toEqual({ status: "rejected", code: "segment_conflict" });
  });

  it.each([
    "missing_stream",
    "overlap",
    "same_offset",
    "outside_boundary",
    "duplicate_object",
    "duplicate_egress",
    "conflicting_track",
    "origin_url",
  ] as const)("rejects %s even when listed in the inventory", (failure) => {
    const source = fixture();
    const [first, ...rest] = source.verifiedSegments;
    if (!first) throw new Error("Missing fixture receipt");
    const secondCamera = receipt("remote", "camera", 10, 200);
    const replacement = {
      missing_stream: rest,
      overlap: [...rest, first, receipt("remote", "camera", 300, 50)],
      same_offset: [
        ...rest,
        first,
        {
          ...secondCamera,
          binding: {
            ...secondCamera.binding,
            segmentId: "second",
            trackSid: "second",
            egressId: "second",
            objectKey: "private/second",
          },
        },
      ],
      outside_boundary: [...rest, receipt("remote", "microphone", 1)],
      duplicate_object: [
        ...rest,
        { ...first, binding: { ...first.binding, objectKey: rest[0]?.binding.objectKey ?? "" } },
      ],
      duplicate_egress: [
        ...rest,
        { ...first, binding: { ...first.binding, egressId: rest[0]?.binding.egressId ?? "" } },
      ],
      conflicting_track: [
        ...rest,
        { ...first, binding: { ...first.binding, trackSid: rest[0]?.binding.trackSid ?? "" } },
      ],
      origin_url: [
        ...rest,
        { ...first, binding: { ...first.binding, objectKey: "https://example.test/media" } },
      ],
    }[failure];
    expect(buildChapterManifest(withSegments(source, replacement))).toEqual({
      status: "rejected",
      code: "segment_conflict",
    });
  });

  it.each([
    "hole",
    "duplicate",
    "wrong_setup",
    "wrong_authority",
    "bad_time",
    "backward_time",
    "no_lock",
    "bad_turn",
    "after_close",
  ] as const)("rejects ledger conflict %s", (failure) => {
    const source = fixture();
    const events = [...source.ledger.events];
    switch (failure) {
      case "hole":
        events.splice(5, 1);
        break;
      case "duplicate":
        events[5] = { ...events[5]!, sequence: 5 };
        break;
      case "wrong_setup":
        events[5] = { ...events[5]!, setupId: "other" };
        break;
      case "wrong_authority":
        events[5] = { ...events[5]!, authorityRevision: 3 };
        break;
      case "bad_time":
        events[5] = { ...events[5]!, occurredAt: startedAt - 1 };
        break;
      case "backward_time":
        events[8] = { ...events[8]!, occurredAt: startedAt + 99, recordingOffsetMs: 99 };
        break;
      case "no_lock":
        events[13] = { ...events[13]!, reason: "interrupted" };
        break;
      case "bad_turn":
        events[9] = { ...events[9]!, turnId: "missing" };
        break;
      case "after_close":
        events.push(event(15, "baton_open", 950, { batonVersion: 6, turnId: "late-turn" }));
        break;
    }
    expect(
      buildChapterManifest({
        ...source,
        ledger: {
          ...source.ledger,
          events,
          closedSequence: source.ledger.closedSequence + (failure === "after_close" ? 1 : 0),
        },
      }),
    ).toEqual({ status: "rejected", code: "ledger_conflict" });
  });

  it.each([
    "unapproved",
    "wrong_chapter",
    "wrong_turn",
    "missing_asset",
    "duplicate",
    "url",
    "bad_caption_timing",
    "wrong_speaker",
  ] as const)("rejects asset conflict %s", (failure) => {
    const source = fixture();
    const [image, caption] = source.assets;
    const assets = {
      unapproved: [{ ...image, approval: "pending" } as unknown as typeof image, caption],
      wrong_chapter: [{ ...image, chapterId: "other" }, caption],
      wrong_turn: [{ ...image, turnId: "other" }, caption],
      missing_asset: [image],
      duplicate: [image, image],
      url: [{ ...image, objectKey: "https://example.test/image" }, caption],
      bad_caption_timing: [image, { ...caption, interval: { startMs: 399, endMs: 800 } }],
      wrong_speaker: [image, { ...caption, speaker: "child" as const }],
    }[failure];
    expect(buildChapterManifest({ ...source, assets })).toEqual({
      status: "rejected",
      code: "asset_conflict",
    });
  });

  function checkpointFixture() {
    const base = fixture();
    const checkpointAt = 15 * 60_000;
    const source = {
      ...base,
      chapter: { ...base.chapter, version: 12 },
      recording: { ...base.recording, stoppedAt: startedAt + 31 * 60_000 },
    };
    const seen = { batonVersion: 5, chapterVersion: 5 };
    return withEvents(source, [
      ...source.ledger.events.slice(0, 12),
      event(13, "turn_cancelled", checkpointAt, {
        ...seen,
        turnId: "child-turn",
        role: "child",
        reason: "expired",
      }),
      event(14, "checkpoint_shown", checkpointAt, seen),
    ]);
  }

  function timedClose(
    source: Source,
    kind: "chapter_ending" | "chapter_pausing" | "chapter_hard_end",
    offsetMs = 15 * 60_000 + 1,
  ): Source {
    const latest = source.ledger.events.at(-1)!;
    const stamp = {
      batonVersion: latest.batonVersion + 1,
      chapterVersion: latest.chapterVersion + 1,
    };
    return withEvents(source, [
      ...source.ledger.events,
      event(latest.sequence + 1, kind, offsetMs, stamp),
      event(latest.sequence + 2, "baton_locked", offsetMs, {
        ...stamp,
        role: "child",
        reason: "closed",
      }),
    ]);
  }

  it.each(["chapter_ending", "chapter_pausing", "chapter_hard_end"] as const)(
    "accepts checkpoint then %s with a terminal lock and no new scene",
    (kind) => {
      const source = timedClose(
        checkpointFixture(),
        kind,
        kind === "chapter_hard_end" ? 30 * 60_000 : undefined,
      );
      expect(built(source).scenes).toHaveLength(1);
    },
  );

  it("admits the reviewed ending scene after the terminal lock", () => {
    const source = timedClose(checkpointFixture(), "chapter_ending");
    const lock = source.ledger.events.at(-1)!;
    const endingAt = lock.recordingOffsetMs;
    const ending = event(lock.sequence + 1, "scene_published", endingAt, {
      sceneVersion: 2,
      batonVersion: lock.batonVersion,
      chapterVersion: lock.chapterVersion,
    });
    const [image, caption] = source.assets;
    if (image?.kind !== "scene" || caption?.kind !== "captions") {
      throw new Error("Missing approved scene assets");
    }
    const manifest = built({
      ...withEvents(source, [...source.ledger.events, ending]),
      assets: [
        image,
        caption,
        {
          ...image,
          sceneVersion: 2,
          turnId: undefined,
          assetId: "ending-art",
          objectKey: "private/ending.png",
        },
        {
          ...caption,
          sceneVersion: 2,
          turnId: undefined,
          assetId: "ending-captions",
          objectKey: "private/ending.vtt",
          speaker: "narrator",
          interval: { startMs: endingAt, endMs: endingAt + 99 },
        },
      ],
    });
    expect(manifest.scenes.map(({ interval }) => interval)).toEqual([
      { startMs: 400, endMs: endingAt },
      { startMs: endingAt, endMs: 31 * 60_000 },
    ]);
  });

  it("can continue into an already overdue checkpoint, then resume the same holder", () => {
    const source = checkpointFixture();
    const offsetMs = 20 * 60_000 + 1;
    const overdue = { batonVersion: 6, chapterVersion: 6 };
    const resumed = { batonVersion: 7, chapterVersion: 7 };
    const events = [
      ...source.ledger.events,
      event(15, "chapter_continued", offsetMs, overdue),
      event(16, "checkpoint_shown", offsetMs, overdue),
      event(17, "chapter_continued", offsetMs + 1, resumed),
      event(18, "baton_open", offsetMs + 1, { ...resumed, role: "child", turnId: "resumed" }),
      ...normalStop(19, offsetMs + 2, 8, 7, "resumed", "child"),
    ];
    expect(
      built(withEvents(source, events))
        .ledger.events.slice(14)
        .map(({ kind }) => kind),
    ).toEqual([
      "chapter_continued",
      "checkpoint_shown",
      "chapter_continued",
      "baton_open",
      "turn_cancelled",
      "baton_locked",
    ]);
  });

  it("accepts a normal stop during a checkpoint without cancelling its turn twice", () => {
    const source = checkpointFixture();
    const events = [
      ...source.ledger.events,
      event(15, "baton_locked", 15 * 60_000 + 1, {
        batonVersion: 6,
        chapterVersion: 5,
        role: "child",
        turnId: "child-turn",
        reason: "closed",
      }),
    ];
    expect(built(withEvents(source, events)).ledger.closedSequence).toBe(15);
  });

  it("accepts a hard end that skips an uncommitted checkpoint version and cancels processing", () => {
    const source = checkpointFixture();
    const offsetMs = 30 * 60_000;
    const close = { batonVersion: 8, chapterVersion: 5 };
    const child = { turnId: "child-turn", role: "child" } as const;
    const events = [
      ...source.ledger.events.slice(0, 12),
      event(13, "turn_started", 500, { ...child, batonVersion: 5 }),
      event(14, "turn_submitted", 600, { ...child, batonVersion: 6 }),
      event(15, "turn_cancelled", offsetMs, { ...child, ...close, reason: "closed" }),
      event(16, "chapter_hard_end", offsetMs, close),
      event(17, "baton_locked", offsetMs, { ...close, role: "child", reason: "closed" }),
    ];
    expect(built(withEvents(source, events)).scenes).toHaveLength(1);
  });

  function interruptedFixture(phase: "capturing" | "processing" = "processing") {
    const source = fixture();
    const capture = source.ledger.events.slice(0, phase === "processing" ? 9 : 8);
    const stamp = {
      turnId: "turn",
      reason: "interrupted",
      batonVersion: capture.length - 5,
      callVersion: 3,
    } as const;
    return withEvents({ ...source, assets: [] }, [
      ...capture,
      event(capture.length + 1, "turn_cancelled", 300, stamp),
      event(capture.length + 2, "baton_locked", 300, stamp),
    ]);
  }

  it.each(["capturing", "processing"] as const)(
    "accepts interruption during %s with either a sealed stop or a fresh same-holder turn",
    (phase) => {
      const source = interruptedFixture(phase);
      const lock = source.ledger.events.at(-1)!;
      const sequence = lock.sequence + 1;
      const batonVersion = lock.batonVersion + 1;
      expect(built(source).scenes).toEqual([]);
      expect(
        built(
          withEvents(source, [
            ...source.ledger.events,
            event(sequence, "baton_open", 500, { turnId: "resumed", batonVersion, callVersion: 4 }),
            ...normalStop(sequence + 1, 600, batonVersion + 1, 4, "resumed", "remote").map(
              (entry) => ({ ...entry, callVersion: 4 }),
            ),
          ]),
        ).scenes,
      ).toEqual([]);
    },
  );

  it("accepts a direct checkpoint after a suspended turn without recancelling it", () => {
    const source = interruptedFixture();
    const offsetMs = 15 * 60_000;
    const events = [
      ...source.ledger.events,
      event(12, "checkpoint_shown", offsetMs, {
        batonVersion: 5,
        chapterVersion: 5,
        callVersion: 4,
      }),
      event(13, "baton_locked", offsetMs + 1, {
        batonVersion: 6,
        chapterVersion: 5,
        callVersion: 4,
        turnId: "turn",
        reason: "closed",
      }),
    ];
    expect(
      built(
        withEvents(
          {
            ...source,
            recording: { ...source.recording, stoppedAt: startedAt + offsetMs + 2 },
          },
          events,
        ),
      ).scenes,
    ).toEqual([]);
  });

  it.each([
    ["passed", false, "child"],
    ["cancelled", true, "remote"],
    ["expired", true, "remote"],
  ] as const)(
    "accepts %s followed by the matching replacement baton",
    (reason, capturing, holder) => {
      const source = fixture();
      const events = source.ledger.events.slice(0, capturing ? 8 : 7);
      const sequence = events.length + 1;
      const batonVersion = capturing ? 3 : 2;
      const offsetMs = reason === "expired" ? 60_100 : 150;
      events.push(
        event(sequence, "turn_cancelled", offsetMs, { batonVersion, reason, turnId: "turn" }),
      );
      if (reason === "passed") {
        events.push(
          event(sequence + 1, "baton_passed", offsetMs, { batonVersion, turnId: "turn" }),
        );
      }
      events.push(
        event(events.length + 1, "baton_open", offsetMs, {
          batonVersion,
          role: holder,
          turnId: "replacement",
        }),
      );
      events.push(
        ...normalStop(events.length + 1, offsetMs + 1, batonVersion + 1, 4, "replacement", holder),
      );
      expect(
        built(
          withEvents(
            {
              ...source,
              assets: [],
              recording: {
                ...source.recording,
                stoppedAt: startedAt + Math.max(1000, offsetMs + 2),
              },
            },
            events,
          ),
        ).scenes,
      ).toEqual([]);
    },
  );

  it.each([
    ["orphaned cancellation", 13, { turnId: "unseen" }],
    ["wrong cancellation holder", 13, { role: "remote" }],
    ["wrong cancellation reason for checkpoint", 13, { reason: "passed" }],
    ["scene before publication", 9, { kind: "scene_published", sceneVersion: 1 }],
    ["pass in a later mutation", 11, { batonVersion: 5 }],
    ["pass out of order", 11, { kind: "baton_open", turnId: "unseen" }],
    ["reuse completed turn ID", 12, { turnId: "turn" }],
    ["baton stays with publishing holder", 12, { role: "remote" }],
    ["child checkpoint event", 14, { role: "child" }],
    [
      "checkpoint with an open turn",
      13,
      { kind: "checkpoint_shown", role: "remote", reason: undefined, turnId: undefined },
    ],
    [
      "checkpoint in a separate mutation",
      14,
      { recordingOffsetMs: 15 * 60_000 + 1, occurredAt: startedAt + 15 * 60_000 + 1 },
    ],
    ["pause before checkpoint", 14, { kind: "chapter_pausing" }],
    ["second checkpoint without continue", 15, { kind: "checkpoint_shown" }],
    ["child pause decision", 15, { role: "child" }],
    [
      "repeated closing decision",
      16,
      { kind: "chapter_pausing", role: "remote", reason: undefined },
    ],
    [
      "continued instead of closing lock",
      16,
      { kind: "chapter_continued", role: "remote", reason: undefined },
    ],
  ] satisfies Array<[string, number, Partial<Event>]>)("rejects %s", (_name, sequence, patch) => {
    const source = timedClose(checkpointFixture(), "chapter_pausing");
    const events = source.ledger.events.map((entry) =>
      entry.sequence === sequence ? { ...entry, ...patch } : entry,
    );
    expect(buildChapterManifest(withEvents(source, events))).toEqual({
      status: "rejected",
      code: "ledger_conflict",
    });
  });

  it.each(["republish", "repeat_cancel", "wrong_resume_holder", "reuse_interrupted_turn"] as const)(
    "rejects %s after locking a submitted turn",
    (failure) => {
      const source = interruptedFixture();
      const events = [...source.ledger.events];
      const stamp = { batonVersion: 5, callVersion: 4 };
      const invalid = {
        republish: event(12, "scene_published", 450, { ...stamp, turnId: "turn", sceneVersion: 1 }),
        repeat_cancel: event(12, "turn_cancelled", 450, {
          ...stamp,
          turnId: "turn",
          reason: "closed",
        }),
        wrong_resume_holder: event(12, "baton_open", 450, {
          ...stamp,
          turnId: "resume",
          role: "child",
        }),
        reuse_interrupted_turn: event(12, "baton_open", 450, { ...stamp, turnId: "turn" }),
      }[failure];
      events.push(invalid);
      events.push(
        ...normalStop(13, 900, 6, 4, invalid.turnId!, invalid.role).map((entry) => ({
          ...entry,
          callVersion: 4,
        })),
      );
      expect(buildChapterManifest(withEvents(source, events))).toEqual({
        status: "rejected",
        code: "ledger_conflict",
      });
    },
  );

  it.each(["chapter_ending", "chapter_pausing", "chapter_hard_end"] as const)(
    "rejects a fallback after %s locks, and an ordinary scene after pause or hard end",
    (kind) => {
      const source = timedClose(
        checkpointFixture(),
        kind,
        kind === "chapter_hard_end" ? 30 * 60_000 : undefined,
      );
      const lock = source.ledger.events.at(-1)!;
      const events = [
        ...source.ledger.events,
        {
          ...lock,
          sequence: lock.sequence + 1,
          kind: kind === "chapter_ending" ? "scene_fallback" : "scene_published",
          role: "remote",
          reason: undefined,
          sceneVersion: 2,
        },
      ] satisfies Event[];
      expect(buildChapterManifest(withEvents(source, events))).toEqual({
        status: "rejected",
        code: "ledger_conflict",
      });
    },
  );

  it.each([
    "DELETING",
    "DELETED",
    "STORY_ACTIVE",
    "quarantined",
    "recording",
    "production",
  ] as const)("denies build and validation for %s", (state) => {
    const source = fixture();
    const denied = {
      ...source,
      ...(state === "production" && { scope: { ...source.scope, environment: state } }),
      ...(state === "recording" && { recording: { ...source.recording, phase: state } }),
      ...(["DELETING", "DELETED", "STORY_ACTIVE"].includes(state) && {
        chapter: { ...source.chapter, status: state },
      }),
      ...(state === "quarantined" && { chapter: { ...source.chapter, retention: state } }),
    } as unknown as Source;
    expect(buildChapterManifest(denied)).toEqual({
      status: "rejected",
      code: "chapter_unavailable",
    });
    expect(validateChapterManifest(built(source), denied)).toBe(false);
  });
});
