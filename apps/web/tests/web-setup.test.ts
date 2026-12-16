import { afterEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { changeChapterSetup, loadChapterSetup } from "../app/app/calls/actions";
import {
  chapterSetupBindingSchema,
  chapterSetupCanChoose,
  chapterSetupCanLock,
  chapterSetupCategoryLabel,
  chapterSetupChoice,
  chapterSetupCommandSchema,
  chapterSetupProgress,
  chapterSetupRoleCopy,
  chapterSetupTurnCopy,
  chapterSetupViewSchema,
  chapterSetupVisible,
  ChapterSetupController,
} from "../app/app/calls/chapter-setup";
import type {
  ChapterSetupBinding,
  ChapterSetupChoice,
  ChapterSetupCommand,
  ChapterSetupRole,
  ChapterSetupView,
} from "../app/app/calls/chapter-setup";
import { clerkCallBackend } from "../app/app/calls/convex";
import { CallServerFailure } from "../app/app/calls/model";
import type { CallStatus } from "../app/app/calls/model";
import type { ChapterRecordingView } from "../app/app/calls/recording";

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  auth.mockReset();
});

const callId = "call_fixture";
const participantSid = "PA_fixture";
const binding = { callId, participantSid };
const requestId = "00000000-0000-4000-8000-000000000001";
const continuation = {
  chapterNumber: 2,
  title: "The Moon Garden",
  summary: "A tiny dragon found a sleepy comet in the moon garden.",
};

const catalogue = {
  character: [
    { id: "character_tiny", label: "Tiny dragon" },
    { id: "character_rabbit", label: "Rocket rabbit" },
  ],
  setting: [
    { id: "setting_ring", label: "Rainbow ring" },
    { id: "setting_moon", label: "Moon garden" },
  ],
  problem: [
    { id: "problem_comet", label: "Sleepy comet" },
    { id: "problem_lost", label: "Lost starlight" },
  ],
  tone: [
    { id: "tone_cozy", label: "Cozy and kind" },
    { id: "tone_brave", label: "Brave and bold" },
  ],
  visualFormat: [
    { id: "visualFormat_candy", label: "Candy colors" },
    { id: "visualFormat_night", label: "Night sky" },
  ],
} as const;

type SetupCategory = keyof typeof catalogue;

function option(category: SetupCategory, index: number) {
  return catalogue[category][index]!;
}

function choice(category: SetupCategory, index: number, role: ChapterSetupRole = "child") {
  const selected = option(category, index);
  return {
    category,
    optionId: selected.id,
    label: selected.label,
    role,
  } satisfies ChapterSetupChoice;
}

const allChoices = [
  choice("character", 0, "child"),
  choice("setting", 0, "remote"),
  choice("problem", 0, "child"),
  choice("tone", 0, "remote"),
  choice("visualFormat", 0, "child"),
];

function setupView(overrides: Partial<ChapterSetupView> = {}): ChapterSetupView {
  return {
    callId,
    version: 20,
    authorityRevision: 7,
    chapterVersion: 0,
    role: "child",
    phase: "choosing",
    actor: "child",
    category: "character",
    options: [option("character", 0), option("character", 1)],
    choices: [],
    batonVersion: 0,
    ...overrides,
  };
}

function commandInput(overrides: Partial<ChapterSetupCommand> = {}): ChapterSetupCommand {
  return {
    ...binding,
    expectedCallVersion: 20,
    expectedAuthorityRevision: 7,
    expectedChapterVersion: 0,
    requestId,
    command: "choose",
    optionId: "character_tiny",
    ...overrides,
  } as ChapterSetupCommand;
}

function recordingView(overrides: Partial<ChapterRecordingView> = {}): ChapterRecordingView {
  return {
    callId,
    version: 24,
    authorityRevision: 7,
    boundaryVersion: 1,
    role: "child",
    phase: "recording",
    canPublish: true,
    canStart: false,
    canStop: true,
    activeStreams: 4,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type ReadFn = (input: ChapterSetupBinding) => Promise<ChapterSetupView | null>;
type CommandFn = (input: ChapterSetupCommand) => Promise<ChapterSetupView | null>;
type ReadMock = Mock<ReadFn>;
type CommandMock = Mock<CommandFn>;

function setupFixture(
  options: {
    view?: ChapterSetupView | null;
    read?: ReadMock;
    command?: CommandMock;
    current?: () => boolean;
    role?: ChapterSetupRole;
    authorityRevision?: number;
    uuid?: () => string;
    online?: boolean;
  } = {},
) {
  const read =
    options.read ??
    vi.fn<ReadFn>(async () => (options.view === undefined ? setupView() : options.view));
  const command = options.command ?? vi.fn<CommandFn>(async () => setupView());
  const controller = new ChapterSetupController({
    callId,
    participantSid,
    isConnectionCurrent: options.current ?? (() => true),
    role: options.role,
    authorityRevision: options.authorityRevision,
    transport: { read, command },
    uuid: options.uuid ?? (() => requestId),
    online: options.online ?? true,
  });
  return { controller, read, command };
}

function baseJourney(): ChapterSetupView[] {
  const steps: ChapterSetupView[] = [];
  const sequence: {
    actor: ChapterSetupRole;
    category: SetupCategory;
  }[] = [
    { actor: "child", category: "character" },
    { actor: "remote", category: "setting" },
    { actor: "child", category: "problem" },
    { actor: "remote", category: "tone" },
    { actor: "child", category: "visualFormat" },
  ];
  sequence.forEach((step, index) => {
    steps.push(
      setupView({
        version: 20,
        chapterVersion: 3,
        phase: "choosing",
        actor: step.actor,
        category: step.category,
        options: [option(step.category, 0), option(step.category, 1)],
        choices: allChoices.slice(0, index),
        batonVersion: 0,
      }),
    );
  });
  steps.push(
    setupView({
      version: 20,
      chapterVersion: 3,
      phase: "confirming",
      actor: "remote",
      category: null,
      options: [],
      choices: allChoices,
      batonVersion: 0,
    }),
  );
  steps.push(
    setupView({
      version: 20,
      chapterVersion: 5,
      phase: "locked",
      actor: "remote",
      category: null,
      options: [],
      choices: allChoices,
      batonVersion: 1,
    }),
  );
  return steps;
}

function journeyFixture(role: ChapterSetupRole) {
  const views = baseJourney().map((view) => ({ ...view, role }));
  let step = 0;
  const read = vi.fn<ReadFn>(async () => views[step] ?? null);
  const command = vi.fn<CommandFn>(async () => {
    if (step + 1 >= views.length) return null;
    step += 1;
    return views[step];
  });
  const controller = new ChapterSetupController({
    callId,
    participantSid,
    isConnectionCurrent: () => true,
    transport: { read, command },
    uuid: () => crypto.randomUUID(),
  });
  return {
    controller,
    read,
    command,
    views,
    advance(to: number) {
      step = to;
      return controller.refresh();
    },
    step: () => step,
  };
}

describe("chapter setup contract", () => {
  it.each(["child", "remote"] as const)(
    "accepts a recap on the %s side while choosing and confirming",
    (role) => {
      const choosing = setupView({ role, continuation });
      expect(chapterSetupViewSchema.parse(choosing)).toEqual(choosing);
      expect(chapterSetupProgress(choosing)).toEqual({ chosen: 0, total: 5, current: 1 });

      const confirming = { ...baseJourney()[5]!, role, continuation };
      expect(chapterSetupViewSchema.parse(confirming)).toEqual(confirming);

      const locked = { ...baseJourney()[6]!, role };
      expect(chapterSetupViewSchema.parse(locked)).not.toHaveProperty("continuation");
      expect(chapterSetupViewSchema.safeParse({ ...locked, continuation }).success).toBe(false);
      expect(chapterSetupViewSchema.parse(setupView({ role }))).not.toHaveProperty("continuation");
    },
  );

  it("accepts exact recap bounds", () => {
    const maximum = {
      chapterNumber: Number.MAX_SAFE_INTEGER,
      title: "a".repeat(64),
      summary: "b".repeat(240),
    };
    expect(chapterSetupViewSchema.parse(setupView({ continuation: maximum }))).toMatchObject({
      continuation: maximum,
    });
    expect(
      chapterSetupViewSchema.parse(
        setupView({ continuation: { ...continuation, title: "a", summary: "b" } }),
      ),
    ).toMatchObject({ continuation: { ...continuation, title: "a", summary: "b" } });
  });

  it.each([
    null,
    {},
    { ...continuation, chapterNumber: 1 },
    { ...continuation, chapterNumber: 2.5 },
    { ...continuation, chapterNumber: "2" },
    { ...continuation, chapterNumber: Number.MAX_SAFE_INTEGER + 1 },
    { ...continuation, title: "" },
    { ...continuation, title: " \t" },
    { ...continuation, title: "a".repeat(65) },
    { ...continuation, title: " ".repeat(64) + "a" },
    { ...continuation, summary: "" },
    { ...continuation, summary: "\n  " },
    { ...continuation, summary: "b".repeat(241) },
    { ...continuation, previousChapterId: "private" },
  ])("rejects malformed recap %j", (malformed) => {
    expect(
      chapterSetupViewSchema.safeParse({ ...setupView(), continuation: malformed }).success,
    ).toBe(false);
  });

  it("accepts the exact choosing, confirming and locked projections and rejects drift", () => {
    const choosing = setupView();
    const confirming = setupView({
      version: 25,
      chapterVersion: 5,
      phase: "confirming",
      actor: "remote",
      category: null,
      options: [],
      choices: allChoices,
    });
    const locked = setupView({
      version: 26,
      chapterVersion: 6,
      phase: "locked",
      actor: null,
      category: null,
      options: [],
      choices: allChoices,
      batonVersion: 1,
    });
    for (const view of [choosing, confirming, locked]) {
      expect(chapterSetupViewSchema.safeParse(view).success).toBe(true);
    }
    expect(
      chapterSetupViewSchema.safeParse({
        ...choosing,
        options: [{ id: "character-moon-cat", label: "Moon Cat" }],
      }).success,
    ).toBe(true);
    for (const [index, malformed] of [
      { ...choosing, callId: "" },
      { ...choosing, version: 0 },
      { ...choosing, chapterVersion: -1 },
      { ...choosing, phase: "CHOOSING" },
      { ...choosing, role: "nearby" },
      { ...choosing, actor: null },
      { ...choosing, category: null },
      { ...choosing, category: "mood" },
      { ...choosing, options: [] },
      { ...choosing, batonVersion: 1 },
      { ...choosing, choices: allChoices },
      { ...choosing, extra: true },
      { ...choosing, options: [option("character", 0), option("character", 0)] },
      { ...choosing, choices: [choice("setting", 0, "child")] },
      { ...confirming, choices: allChoices.slice(0, 4) },
      { ...confirming, options: [option("character", 0)] },
      { ...confirming, category: "character" },
      { ...confirming, batonVersion: 1 },
      { ...locked, batonVersion: 0 },
      { ...locked, choices: allChoices.slice(0, 4) },
      { ...locked, choices: [allChoices[0], allChoices[0], ...allChoices.slice(2)] },
    ].entries()) {
      expect(
        chapterSetupViewSchema.safeParse(malformed).success,
        `malformed setup projection ${index}`,
      ).toBe(false);
    }
  });

  it("accepts only choose-with-option and lock-without-option commands", () => {
    expect(chapterSetupBindingSchema.safeParse(binding).success).toBe(true);
    expect(
      chapterSetupBindingSchema.safeParse({ ...binding, participantSid: "TA_fixture" }).success,
    ).toBe(false);
    expect(chapterSetupCommandSchema.safeParse(commandInput()).success).toBe(true);
    const { optionId: _omitted, ...lockBase } = commandInput() as Extract<
      ChapterSetupCommand,
      { command: "choose" }
    >;
    expect(chapterSetupCommandSchema.safeParse({ ...lockBase, command: "lock" }).success).toBe(
      true,
    );
    for (const malformed of [
      { ...commandInput(), command: "lock" },
      { ...commandInput(), command: "choose", optionId: undefined },
      { ...commandInput(), command: "choose", optionId: "not an option" },
      { ...commandInput(), command: "choose", extra: true },
      { ...commandInput(), expectedChapterVersion: -1 },
      { ...commandInput(), expectedCallVersion: 0 },
      { ...commandInput(), requestId: "not-a-uuid" },
      { ...commandInput(), participantSid: "TA_fixture" },
    ]) {
      expect(chapterSetupCommandSchema.safeParse(malformed).success).toBe(false);
    }
  });

  it("exposes stable category, attribution, turn, progress and lock copy", () => {
    const view = setupView({ choices: allChoices.slice(0, 2), chapterVersion: 2 });
    expect(Object.keys(chapterSetupCategoryLabel)).toHaveLength(5);
    expect(chapterSetupProgress(view)).toEqual({ chosen: 2, total: 5, current: 3 });
    expect(chapterSetupChoice(view, "character")).toMatchObject({ label: "Tiny dragon" });
    expect(chapterSetupChoice(view, "tone")).toBeNull();
    expect(chapterSetupRoleCopy("child", "child")).toBe("You");
    expect(chapterSetupRoleCopy("remote", "child")).toBe("The other grown-up");
    expect(chapterSetupCanChoose(setupView(), "character_tiny")).toBe(true);
    expect(chapterSetupCanChoose(setupView({ actor: "remote" }), "character_tiny")).toBe(false);
    expect(chapterSetupCanChoose(view, "character_tiny")).toBe(false);
    expect(chapterSetupCanChoose(setupView(), "unknown_option")).toBe(false);
    expect(chapterSetupCanLock(view)).toBe(false);
    expect(
      chapterSetupCanLock(
        setupView({
          phase: "confirming",
          actor: "remote",
          category: null,
          options: [],
          choices: allChoices,
          role: "remote",
        }),
      ),
    ).toBe(true);
    expect(chapterSetupTurnCopy(setupView()).title).toBe("Your turn");
    expect(chapterSetupTurnCopy(setupView({ actor: "remote" })).detail).toMatch(
      /choosing the character/i,
    );
    expect(
      chapterSetupTurnCopy(
        setupView({
          phase: "confirming",
          actor: "remote",
          category: null,
          options: [],
          choices: allChoices,
        }),
      ).title,
    ).toBe("Waiting for the lock");
    expect(
      chapterSetupTurnCopy(
        setupView({
          phase: "locked",
          actor: null,
          category: null,
          options: [],
          choices: allChoices,
          batonVersion: 1,
        }),
      ).detail,
    ).toMatch(/first story turn/i);
  });

  it("shows choices only for an active call connection with four confirmed streams", () => {
    const status = (value: string) => value as CallStatus;
    expect(
      chapterSetupVisible({
        callStatus: status("ACTIVE"),
        connected: true,
        recording: recordingView(),
        role: "child",
      }),
    ).toBe(true);
    for (const blocked of [
      {
        callStatus: status("HANDOFF_CONFIRMED"),
        connected: true,
        recording: recordingView(),
        role: "child" as const,
      },
      {
        callStatus: status("RECONNECTING"),
        connected: true,
        recording: recordingView(),
        role: "child" as const,
      },
      {
        callStatus: status("ENDING"),
        connected: true,
        recording: recordingView(),
        role: "child" as const,
      },
      {
        callStatus: status("ENDED"),
        connected: true,
        recording: recordingView(),
        role: "child" as const,
      },
      {
        callStatus: status("EXPIRED"),
        connected: true,
        recording: recordingView(),
        role: "child" as const,
      },
      {
        callStatus: status("ACTIVE"),
        connected: false,
        recording: recordingView(),
        role: "child" as const,
      },
      {
        callStatus: status("ACTIVE"),
        connected: true,
        recording: null,
        role: "child" as const,
      },
      {
        callStatus: status("ACTIVE"),
        connected: true,
        recording: recordingView({ activeStreams: 3 }),
        role: "child" as const,
      },
      {
        callStatus: status("ACTIVE"),
        connected: true,
        recording: recordingView({ phase: "degraded" }),
        role: "child" as const,
      },
      {
        callStatus: status("ACTIVE"),
        connected: true,
        recording: recordingView({ phase: "starting" }),
        role: "child" as const,
      },
      {
        callStatus: status("ACTIVE"),
        connected: true,
        recording: recordingView({ phase: "off" }),
        role: "child" as const,
      },
      {
        callStatus: status("ACTIVE"),
        connected: true,
        recording: recordingView({ role: "remote" }),
        role: "child" as const,
      },
    ]) {
      expect(chapterSetupVisible(blocked)).toBe(false);
    }
  });
});

describe("chapter setup server binding", () => {
  it("uses the authenticated Convex setup query and mutation paths", async () => {
    auth.mockResolvedValue({
      userId: "adult",
      sessionId: "session_fixture",
      sessionClaims: { aud: "convex" },
      getToken: async () => "synthetic",
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: "success", value: setupView() }))
      .mockResolvedValueOnce(Response.json({ status: "success", value: null }))
      .mockResolvedValueOnce(
        Response.json({ status: "success", value: { ...setupView(), roomName: "leak" } }),
      );
    vi.stubGlobal("fetch", fetcher);
    const backend = await clerkCallBackend("session_fixture");
    await expect(backend.chapterSetup(binding)).resolves.toEqual(setupView());
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "https://fixture.convex.cloud/api/query",
      expect.objectContaining({
        headers: { Authorization: "Bearer synthetic", "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "chapterSetup:read",
          args: [binding],
          format: "convex_encoded_json",
        }),
        cache: "no-store",
      }),
    );
    await expect(backend.commandChapterSetup(commandInput())).resolves.toBeNull();
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "https://fixture.convex.cloud/api/mutation",
      expect.objectContaining({
        body: JSON.stringify({
          path: "chapterSetup:command",
          args: [commandInput()],
          format: "convex_encoded_json",
        }),
        cache: "no-store",
      }),
    );
    await expect(backend.chapterSetup(binding)).rejects.toMatchObject({ reason: "unavailable" });
    expect(() =>
      backend.commandChapterSetup({
        ...commandInput(),
        command: "lock",
      } as unknown as ChapterSetupCommand),
    ).toThrowError(expect.objectContaining({ reason: "invalid" }));
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("keeps the setup actions dev/test-only and validates every input", async () => {
    vi.stubEnv("APP_ENV", "production");
    await expect(loadChapterSetup("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: null,
    });
    await expect(changeChapterSetup("session_fixture", commandInput())).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(auth).not.toHaveBeenCalled();

    vi.stubEnv("APP_ENV", "test");
    await expect(
      loadChapterSetup("session_fixture", { ...binding, participantSid: "TA_fixture" }),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    await expect(
      changeChapterSetup("session_fixture", {
        ...commandInput(),
        command: "lock",
        optionId: "character_tiny",
      } as unknown as ChapterSetupCommand),
    ).resolves.toEqual({ ok: false, reason: "invalid" });
    expect(auth).not.toHaveBeenCalled();
  });

  it("returns setup reads and commands through the authenticated server actions", async () => {
    vi.stubEnv("APP_ENV", "test");
    auth.mockResolvedValue({
      userId: "adult",
      sessionId: "session_fixture",
      sessionClaims: { aud: "convex" },
      getToken: async () => "synthetic",
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const advanced = setupView({
      version: 21,
      chapterVersion: 1,
      actor: "remote",
      category: "setting",
      options: [option("setting", 0), option("setting", 1)],
      choices: [choice("character", 0, "child")],
      continuation,
    });
    const initial = setupView({ continuation });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: "success", value: initial }))
      .mockResolvedValueOnce(Response.json({ status: "success", value: advanced }))
      .mockResolvedValueOnce(
        Response.json({
          status: "success",
          value: { ...advanced, continuation: { ...continuation, summary: " " } },
        }),
      );
    vi.stubGlobal("fetch", fetcher);
    await expect(loadChapterSetup("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: initial,
    });
    await expect(changeChapterSetup("session_fixture", commandInput())).resolves.toEqual({
      ok: true,
      value: advanced,
    });
    await expect(loadChapterSetup("session_fixture", binding)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(auth).toHaveBeenCalledTimes(3);
  });
});

describe("chapter setup controller", () => {
  it("keeps only the current authorized recap across loading, retry, stale reads, and teardown", async () => {
    const issued = deferred<ChapterSetupView | null>();
    const current = setupView({ version: 21, continuation });
    const stale = setupView({
      version: 20,
      continuation: { ...continuation, chapterNumber: 3, title: "Stale title" },
    });
    const ordinary = setupView({ version: 22 });
    const read = vi
      .fn<ReadFn>()
      .mockImplementationOnce(() => issued.promise)
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce(stale)
      .mockResolvedValueOnce(ordinary);
    const { controller } = setupFixture({ read });

    const loading = controller.setEnabled(true);
    expect(controller.getState()).toMatchObject({ status: "loading", view: null });
    issued.reject(new CallServerFailure("unavailable"));
    await loading;
    expect(controller.getState()).toMatchObject({ status: "error", view: null });

    await controller.refresh();
    expect(controller.getState().view?.continuation).toEqual(continuation);
    await controller.refresh();
    expect(controller.getState().view).toEqual(current);

    const delayed = deferred<ChapterSetupView | null>();
    read.mockImplementationOnce(() => delayed.promise);
    await controller.refresh();
    expect(controller.getState().view).toEqual(ordinary);
    const inFlight = controller.refresh();
    controller.accountChanged();
    delayed.resolve(current);
    await inFlight;
    expect(controller.getState()).toMatchObject({ view: null, accountChanged: true });
  });

  it.each(["child", "remote"] as const)(
    "drives the %s side through the alternating five choices and lock",
    async (role) => {
      const fixture = journeyFixture(role);
      await fixture.controller.setEnabled(true);
      expect(fixture.controller.getState()).toMatchObject({
        status: "ready",
        view: { phase: "choosing", actor: "child", role },
      });

      if (role === "child") {
        expect(chapterSetupTurnCopy(fixture.views[0]).title).toBe("Your turn");
        await fixture.controller.choose("character_tiny");
        expect(fixture.step()).toBe(1);
        expect(fixture.controller.getState().view).toMatchObject({
          chapterVersion: 3,
          actor: "remote",
          choices: [{ category: "character" }],
        });
        expect(chapterSetupTurnCopy(fixture.controller.getState().view!).title).toBe(
          "Waiting for the other grown-up",
        );

        await fixture.advance(2);
        await fixture.controller.choose("problem_comet");
        expect(fixture.controller.getState().view).toMatchObject({
          choices: [{ category: "character" }, { category: "setting" }, { category: "problem" }],
        });

        await fixture.advance(4);
        await fixture.controller.choose("visualFormat_candy");
        expect(fixture.controller.getState().view).toMatchObject({
          phase: "confirming",
          actor: "remote",
        });
        await expect(fixture.controller.lock()).resolves.toBeNull();
        expect(fixture.command).toHaveBeenCalledTimes(3);
        expect(fixture.command.mock.calls.map(([input]) => input.command)).toEqual([
          "choose",
          "choose",
          "choose",
        ]);
        expect(
          fixture.command.mock.calls.map(([input]) =>
            input.command === "choose" ? input.optionId : "lock",
          ),
        ).toEqual(["character_tiny", "problem_comet", "visualFormat_candy"]);

        await fixture.advance(6);
        expect(fixture.controller.getState().view).toMatchObject({
          phase: "locked",
          batonVersion: 1,
        });
        expect(chapterSetupTurnCopy(fixture.controller.getState().view!).detail).toMatch(
          /other grown-up.*first story turn/i,
        );
      } else {
        expect(chapterSetupTurnCopy(fixture.views[0]).title).toBe("Waiting for the other grown-up");
        await expect(fixture.controller.choose("character_tiny")).resolves.toBeNull();
        expect(fixture.command).not.toHaveBeenCalled();

        await fixture.advance(1);
        await fixture.controller.choose("setting_ring");
        await fixture.advance(3);
        await fixture.controller.choose("tone_cozy");
        await fixture.advance(5);
        expect(fixture.controller.getState().view).toMatchObject({
          phase: "confirming",
          actor: "remote",
        });
        expect(chapterSetupTurnCopy(fixture.controller.getState().view!).title).toBe(
          "Ready to lock",
        );
        await fixture.controller.lock();
        expect(fixture.controller.getState().view).toMatchObject({
          phase: "locked",
          batonVersion: 1,
        });
        expect(fixture.command).toHaveBeenCalledTimes(3);
        expect(fixture.command.mock.calls.map(([input]) => input.command)).toEqual([
          "choose",
          "choose",
          "lock",
        ]);
        const lock = fixture.command.mock.calls[2]?.[0];
        expect(lock && "optionId" in lock).toBe(false);
        expect(chapterSetupTurnCopy(fixture.controller.getState().view!).detail).toMatch(
          /you.*first story turn/i,
        );
      }

      const ids = fixture.command.mock.calls.map(([input]) => input.requestId);
      expect(new Set(ids).size).toBe(ids.length);
      for (let index = 0; index < ids.length; index += 1) {
        expect(ids[index]).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
      }
    },
  );

  it("reuses one request id after an unknown command outcome and never duplicates a choice", async () => {
    const first = setupView();
    const second = setupView({ version: 21, chapterVersion: 1, actor: "remote" });
    const command = vi
      .fn<CommandFn>()
      .mockRejectedValueOnce(new CallServerFailure("unavailable"))
      .mockResolvedValueOnce(second);
    const fixture = setupFixture({ view: first, command });
    await fixture.controller.setEnabled(true);
    const pending = fixture.controller.choose("character_tiny");
    await expect(fixture.controller.choose("character_rabbit")).resolves.toBeNull();
    await pending;
    expect(fixture.controller.getState()).toMatchObject({
      view: first,
      commandFailure: "unavailable",
    });
    await fixture.controller.choose("character_tiny");
    expect(command).toHaveBeenCalledTimes(2);
    expect(command.mock.calls[0]?.[0].requestId).toBe(command.mock.calls[1]?.[0].requestId);
    expect(fixture.controller.getState().view).toEqual(second);
  });

  it("does not read, choose or lock while backgrounded, offline or disconnected", async () => {
    let current = true;
    const fixture = setupFixture({ view: setupView(), current: () => current });
    await fixture.controller.setEnabled(true);
    expect(fixture.read).toHaveBeenCalledTimes(1);

    fixture.controller.setForeground(false);
    await fixture.controller.refresh();
    await fixture.controller.choose("character_tiny");
    expect(fixture.read).toHaveBeenCalledTimes(1);
    expect(fixture.command).not.toHaveBeenCalled();
    await fixture.controller.setForeground(true);
    expect(fixture.read).toHaveBeenCalledTimes(2);

    fixture.controller.setOnline(false);
    await fixture.controller.refresh();
    await fixture.controller.choose("character_tiny");
    expect(fixture.command).not.toHaveBeenCalled();
    await fixture.controller.setOnline(true);
    expect(fixture.read).toHaveBeenCalledTimes(3);

    current = false;
    await fixture.controller.refresh();
    await fixture.controller.choose("character_tiny");
    expect(fixture.command).not.toHaveBeenCalled();
    current = true;
    await fixture.controller.refresh();
    expect(fixture.read).toHaveBeenCalledTimes(4);
  });

  it("ignores delayed results after backgrounding or a disabled connection", async () => {
    const first = setupView();
    const late = setupView({ version: 22, chapterVersion: 2, actor: "remote" });
    const issued = deferred<ChapterSetupView | null>();
    const read = vi
      .fn<ReadFn>()
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(() => issued.promise);
    const fixture = setupFixture({ read });
    await fixture.controller.setEnabled(true);
    const delayed = fixture.controller.refresh();
    fixture.controller.setForeground(false);
    issued.resolve(late);
    await delayed;
    expect(fixture.controller.getState()).toMatchObject({ view: first, foreground: false });

    const commandIssued = deferred<ChapterSetupView | null>();
    const command = vi.fn<CommandFn>().mockImplementationOnce(() => commandIssued.promise);
    const commandFixture = setupFixture({ view: first, command });
    await commandFixture.controller.setEnabled(true);
    const choosing = commandFixture.controller.choose("character_tiny");
    commandFixture.controller.setEnabled(false);
    commandIssued.resolve(late);
    await choosing;
    expect(commandFixture.controller.getState()).toMatchObject({
      status: "idle",
      view: null,
      pending: null,
    });
  });

  it("fails closed when the projection disappears, changes authority or changes role", async () => {
    const fixture = setupFixture({ view: setupView() });
    await fixture.controller.setEnabled(true);
    fixture.read.mockResolvedValueOnce(null);
    await fixture.controller.refresh();
    expect(fixture.controller.getState()).toMatchObject({
      status: "empty",
      view: null,
      failure: null,
    });
    await fixture.controller.choose("character_tiny");
    expect(fixture.command).not.toHaveBeenCalled();

    const removed = setupFixture({ view: setupView() });
    await removed.controller.setEnabled(true);
    removed.read.mockResolvedValueOnce(null);
    await removed.controller.refresh();
    expect(removed.controller.getState().view).toBeNull();

    const authority = setupFixture({ view: setupView() });
    await authority.controller.setEnabled(true);
    authority.read.mockResolvedValueOnce(setupView({ authorityRevision: 8 }));
    await authority.controller.refresh();
    expect(authority.controller.getState()).toMatchObject({
      status: "error",
      view: null,
      failure: "authority",
    });

    const role = setupFixture({ view: setupView() });
    await role.controller.setEnabled(true);
    role.read.mockResolvedValueOnce(setupView({ role: "remote" }));
    await role.controller.refresh();
    expect(role.controller.getState()).toMatchObject({
      status: "error",
      view: null,
      failure: "authority",
    });
  });

  it("rejects a projection for a different chapter role or authority than its mount", async () => {
    const role = setupFixture({ view: setupView({ role: "remote" }), role: "child" });
    await role.controller.setEnabled(true);
    expect(role.controller.getState()).toMatchObject({
      status: "error",
      view: null,
      failure: "authority",
    });

    const authority = setupFixture({
      view: setupView({ authorityRevision: 8 }),
      authorityRevision: 7,
    });
    await authority.controller.setEnabled(true);
    expect(authority.controller.getState()).toMatchObject({
      status: "error",
      view: null,
      failure: "authority",
    });
  });

  it("ignores out-of-order projections and clears state on disable for recovery", async () => {
    const first = setupView({ chapterVersion: 3, choices: allChoices.slice(0, 3) });
    const fixture = setupFixture({ view: first });
    await fixture.controller.setEnabled(true);
    fixture.read.mockResolvedValueOnce(
      setupView({ chapterVersion: 3, choices: allChoices.slice(0, 2) }),
    );
    await fixture.controller.refresh();
    expect(fixture.controller.getState().view).toEqual(first);

    fixture.controller.setEnabled(false);
    expect(fixture.controller.getState()).toMatchObject({
      status: "idle",
      view: null,
      pending: null,
    });
    const recovered = setupView({
      version: 30,
      chapterVersion: 6,
      phase: "locked",
      actor: null,
      category: null,
      options: [],
      choices: allChoices,
      batonVersion: 1,
    });
    fixture.read.mockResolvedValueOnce(recovered);
    await fixture.controller.setEnabled(true);
    expect(fixture.controller.getState().view).toEqual(recovered);
  });

  it("stops all reads and commands after the adult account changes", async () => {
    const fixture = setupFixture({ view: setupView() });
    await fixture.controller.setEnabled(true);
    fixture.controller.accountChanged();
    await fixture.controller.refresh();
    await fixture.controller.choose("character_tiny");
    expect(fixture.controller.getState().accountChanged).toBe(true);
    expect(fixture.controller.getState().view).toBeNull();
    expect(fixture.read).toHaveBeenCalledTimes(1);
    expect(fixture.command).not.toHaveBeenCalled();

    // A background pause or StrictMode replay must not clear a terminal account change.
    await fixture.controller.setEnabled(false);
    await fixture.controller.setEnabled(true);
    expect(fixture.controller.getState().accountChanged).toBe(true);
    expect(fixture.read).toHaveBeenCalledTimes(1);
  });
});
