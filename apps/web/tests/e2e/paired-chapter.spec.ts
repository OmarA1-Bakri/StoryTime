import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { chapterIllustrationRequests } from "../../../../packages/validators/src/chapterIllustration";
import { chapterTurnStages } from "../../../../packages/validators/src/chapterTurnProcessing";
import { bundle } from "./paired-chapter/bundle";
import type { BrowserRole, Role, createBackend } from "./paired-chapter/backend";
import { stopTrack, verifyTrack } from "./paired-chapter/finalization";
import {
  decodedIllustration,
  fetchIllustration,
  observeIllustrations,
  routeIllustration,
} from "./paired-chapter/illustration";
import {
  fetchOwnerReplayRange,
  fetchReplay,
  playFromLibrary,
  routeReplay,
  verifyOwnerReplayIssuanceDenied,
  verifyReplayRevocation,
  type ReplayResponse,
} from "./paired-chapter/playback";
import { createReplaySandbox, verifyPairedReplay } from "./paired-chapter/replay";
import { verifyPhysicalPurge } from "./paired-chapter/purge";

type Backend = ReturnType<typeof createBackend>;
type Assets = Awaited<ReturnType<typeof bundle>>;

async function client(
  browser: Browser,
  role: BrowserRole,
  assets: Assets,
  backend: Backend,
  contexts: BrowserContext[],
) {
  const { origin, sessions, ISSUED_AT } = assets.backend;
  const context = await browser.newContext({ serviceWorkers: "block" });
  contexts.push(context);
  await context.addCookies([{ name: "__session", value: sessions[role], url: origin }]);
  const unexpected: string[] = [];
  const replayResponses: ReplayResponse[] = [];
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname } = url;
    try {
      if (url.origin === origin) {
        if (await routeReplay(route, backend, role, replayResponses)) return;
        if (await routeIllustration(route, backend, role)) return;
        if (request.method() === "GET") {
          if (
            pathname === "/app/calls" ||
            pathname === "/app/child-mode" ||
            /^\/app\/library(?:\/[\w-]+)?$/.test(pathname)
          ) {
            return await route.fulfill({
              contentType: "text/html",
              body: `<!doctype html><html lang="en"><head>
                <meta charset="utf-8"><link rel="stylesheet" href="/paired.css">
                </head><body data-session="${sessions[role]}"><div id="root"></div>
                <script defer src="/paired.js"></script></body></html>`,
            });
          }
          if (pathname === "/paired.js") {
            return await route.fulfill({ contentType: "text/javascript", body: assets.script });
          }
          if (pathname === "/paired.css") {
            return await route.fulfill({ contentType: "text/css", body: assets.css });
          }
        }
        if (request.method() === "POST") {
          const body = request.postDataJSON();
          if (pathname.startsWith("/fixture/action/")) {
            const result = await backend.action(
              role,
              pathname.slice("/fixture/action/".length),
              body,
            );
            if (result === null) return await route.fulfill({ status: 503 });
            return await route.fulfill({ json: result });
          }
          if (pathname === "/api/livekit/token" && role !== "owner") {
            const result = await backend.token(role, body);
            return await route.fulfill({ status: result.status, json: result.body });
          }
          if (pathname === "/fixture/media" && role !== "owner") {
            if (body.kind === "join") await backend.join(role, body.identity);
            else if (body.kind === "disconnect") backend.disconnects.push(role);
            else if (body.kind === "chapter-join")
              return await route.fulfill({ json: await backend.joinChapter(role, body.identity) });
            else if (body.kind === "chapter-permission")
              return await route.fulfill({
                json: await backend.mediaPermission(role, body.identity),
              });
            else if (body.kind === "chapter-publish")
              await backend.publishChapter(role, body.identity);
            else throw new Error("Unexpected synthetic media event");
            return await route.fulfill({ status: 204 });
          }
        }
      }
      unexpected.push(`${request.method()} ${pathname}`);
      return await route.abort();
    } catch (error) {
      unexpected.push(error instanceof Error ? error.message : pathname);
      return await route.abort();
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  page.on("pageerror", (error) => unexpected.push(error.message));
  await page.clock.install({ time: ISSUED_AT });

  return { page, replayResponses, unexpected };
}

const lobby = (page: Page) => page.locator("[data-lobby-call]");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const recording = (page: Page) => page.locator("[data-recording-call]");
const setup = (page: Page) => page.locator("[data-setup-call]");
const turns = (page: Page) => page.locator(".calls-turns");

async function chapterGrant(page: Page, binding: ReturnType<Backend["binding"]>) {
  return page.evaluate(async (input) => {
    const response = await fetch("/api/livekit/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...input, purpose: "chapter" }),
    });
    return { status: response.status, body: await response.json() };
  }, binding);
}

async function sendTurnCommand(page: Page, command: ReturnType<Backend["turnCommand"]>) {
  return page.evaluate(async (input) => {
    const response = await fetch("/fixture/action/changeChapterTurn", {
      method: "POST",
      body: JSON.stringify([document.body.dataset.session, input]),
    });
    return response.json();
  }, command);
}

function expectedPcm(startMs: number, endMs: number, originMs: number) {
  const firstSample = (startMs - originMs) * 8;
  const sampleCount = (endMs - startMs) * 8;
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    pcm.writeInt16LE(((firstSample + index) % 2048) - 1024, index * 2);
  }
  return pcm;
}

test("both registered browsers recover handoff and converge on recording and the saved story", async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const contexts: BrowserContext[] = [];
  const sandbox = await createReplaySandbox();
  let releaseReads: (() => void) | undefined;
  try {
    const assets = await bundle(sandbox.privateRoot, sandbox.localIllustrationStore.expectedId);
    const backend = assets.backend.createBackend();
    releaseReads = () => {
      backend.releaseSubmitReads();
      backend.releaseSetupReads();
    };
    const remote = await client(browser, "remote", assets, backend, contexts);
    const nearby = await client(browser, "nearby", assets, backend, contexts);
    const adults = [remote.page, nearby.page];
    const rows = (name: string) => backend.db.tables[name] ?? [];
    const refreshBoth = async () => {
      for (const page of adults) await page.clock.fastForward(5_000);
    };
    const expectRecording = async (phase: string, label: string, streams: number) => {
      for (const page of adults) {
        await expect(recording(page)).toHaveAttribute(
          "data-recording-call",
          backend.binding().callId,
        );
        await expect(recording(page)).toHaveAttribute("data-recording-phase", phase);
        await expect(recording(page)).toHaveAttribute("data-recording-streams", String(streams));
        await expect(
          recording(page).getByRole("status").filter({ hasText: label }).first(),
        ).toBeVisible();
      }
    };
    const expectCaptureOff = () => {
      for (const table of [
        "recordings",
        "chapterRecordings",
        "chapterSegments",
        "chapterSegmentEvents",
      ])
        expect(rows(table)).toHaveLength(0);
    };

    const expectChapterDenied = async () => {
      expect(await chapterGrant(nearby.page, backend.binding())).toEqual({
        status: 403,
        body: { error: "chapter_access_denied" },
      });
    };
    const expectNoChildMedia = () => {
      expect(backend.row("chapters")).not.toHaveProperty("childParticipantId");
      expect(rows("chapterMedia")).toHaveLength(0);
      expectCaptureOff();
      expect(backend.grants).toHaveLength(0);
    };

    const expectLobby = async (page: Page, role: Role) => {
      const saved = backend.row("callSessions");
      const panel = lobby(page);
      await expect(heading(page, "Adults first. Recording off.")).toBeVisible();
      await expect(panel).toHaveAttribute("data-lobby-call", saved._id);
      await expect(panel).toHaveAttribute("data-lobby-role", role);
      await expect(panel).toHaveAttribute("data-lobby-status", String(saved.status));
      await expect(panel).toHaveAttribute("data-lobby-version", String(saved.version));
      await expect(panel).toHaveAttribute("data-lobby-authority", String(saved.authorityRevision));
      expect(backend.row("chapters")._id).toBe(saved.chapterId);
    };

    await test.step("Register both browsers, deliver and accept the same foreground call", async () => {
      for (const page of [nearby.page, remote.page]) {
        await page.goto(`${assets.backend.origin}/app/calls`);
        await expect(heading(page, "Start with the adults first.")).toBeVisible();
        await button(page, "Register this browser").click();
        await expect(
          page.getByText("This browser is registered for calls", { exact: false }),
        ).toBeVisible();
      }
      await button(remote.page, "Start call").click();
      await expect(heading(remote.page, "Call request saved")).toBeVisible();
      await nearby.page.bringToFront();
      await nearby.page.clock.fastForward(5_000);
      await heading(nearby.page, "Incoming call").scrollIntoViewIfNeeded();
      await expect(
        nearby.page.getByText("This browser confirmed receipt of the call", { exact: false }),
      ).toBeVisible();
      const saved = backend.row("callSessions");
      expect(saved.status).toBe("RINGING");
      expect(rows("callCommandReceipts")).toEqual([
        expect.objectContaining({ callId: saved._id, command: "deliver" }),
      ]);
      await button(nearby.page, "Accept").click();
      await expect(heading(nearby.page, "You accepted")).toBeVisible();
      await remote.page.bringToFront();
      await remote.page.clock.fastForward(5_000);
      await expect(heading(remote.page, "Call accepted")).toBeVisible();
      expect(backend.row("callSessions").status).toBe("ACCEPTED");
      expect(rows("callSessions")).toHaveLength(1);
      expect(rows("chapters")).toHaveLength(1);
      await expectLobby(remote.page, "remote");
      await expectLobby(nearby.page, "nearby");
      expectNoChildMedia();
    });

    await test.step("Deny premature child authorization and retry lobby readiness", async () => {
      await expectChapterDenied();
      const permission = /I agree to use my camera and microphone/;
      await nearby.page.getByRole("checkbox", { name: permission }).check();
      await button(nearby.page, "Enter unrecorded lobby").click();
      await expect(lobby(nearby.page).getByRole("alert")).toContainText(
        "The call service is unavailable",
      );
      expect(backend.row("callSessions").status).toBe("ACCEPTED");
      expect(backend.joins).toHaveLength(0);
      expectNoChildMedia();

      await nearby.page.getByRole("button", { name: /^(Enter|Rejoin) unrecorded lobby$/ }).click();
      await expect(nearby.page.getByText("Connected. This lobby is not recorded.")).toBeVisible();
      await button(remote.page, "Refresh lobby").click();
      await remote.page.getByRole("checkbox", { name: permission }).check();
      await remote.page.getByRole("button", { name: /^(Enter|Rejoin) unrecorded lobby$/ }).click();
      await expect(remote.page.getByText("Connected. This lobby is not recorded.")).toBeVisible();
      await button(nearby.page, "Refresh lobby").click();
      await expectLobby(remote.page, "remote");
      await expectLobby(nearby.page, "nearby");
      for (const page of adults) {
        await expect(lobby(page)).toHaveAttribute("data-lobby-nearby-present", "true");
        await expect(lobby(page)).toHaveAttribute("data-lobby-remote-present", "true");
      }
      expect(backend.joins.map(({ role }) => role)).toEqual(["nearby", "remote"]);
      expect(backend.joins[0].identity).not.toBe(backend.joins[1].identity);
      expectNoChildMedia();
    });

    await test.step("Verify the caller and show each saved recording decision on both screens", async () => {
      await nearby.page.getByRole("checkbox", { name: /I confirm the remote adult/ }).check();
      await button(nearby.page, "Verify trusted caller").click();
      await expect(lobby(nearby.page)).toHaveAttribute("data-lobby-status", "ADULT_VERIFIED");
      await button(remote.page, "Refresh lobby").click();
      await expectLobby(remote.page, "remote");
      await expectLobby(nearby.page, "nearby");

      await button(remote.page, "Accept recording notice").click();
      await expect(lobby(remote.page)).toHaveAttribute("data-lobby-remote-accepted", "true");
      await button(nearby.page, "Refresh lobby").click();
      await expect(lobby(nearby.page)).toHaveAttribute("data-lobby-remote-accepted", "true");
      for (const page of adults) {
        await expect(lobby(page)).toHaveAttribute("data-lobby-nearby-accepted", "false");
        await expect(button(page, "Confirm child handoff")).toHaveCount(0);
      }
      expect(rows("recordingAcceptances")).toHaveLength(1);
      expect(rows("childModeLocks")).toHaveLength(0);
      expect(rows("recordingHandoffs")).toHaveLength(0);
      await expectChapterDenied();

      await button(nearby.page, "Accept recording notice").click();
      await expect(lobby(nearby.page)).toHaveAttribute("data-lobby-nearby-accepted", "true");
      await button(remote.page, "Refresh lobby").click();
      await expect(lobby(remote.page)).toHaveAttribute("data-lobby-nearby-accepted", "true");
      await expectLobby(remote.page, "remote");
      await expectLobby(nearby.page, "nearby");
      const saved = backend.row("callSessions");
      expect(rows("recordingAcceptances")).toMatchObject([
        {
          callId: saved._id,
          chapterId: saved.chapterId,
          role: "remote",
          noticeVersion: assets.backend.noticeVersion,
        },
        {
          callId: saved._id,
          chapterId: saved.chapterId,
          role: "nearby",
          noticeVersion: assets.backend.noticeVersion,
        },
      ]);
      expectNoChildMedia();
    });

    await test.step("Recover the lost handoff reply and authorize distinct chapter identities only after closure", async () => {
      const { callId } = backend.binding();
      await button(nearby.page, "Confirm child handoff").click();
      await expect(nearby.page).toHaveURL(`${assets.backend.origin}/app/child-mode`);
      await expect(heading(nearby.page, "Story room")).toBeVisible();
      await expect(heading(nearby.page, "Call registration")).toHaveCount(0);
      await remote.page.bringToFront();
      await remote.page.clock.fastForward(5_000);
      await expect(heading(remote.page, "Handoff confirmed")).toBeVisible();
      await expect(heading(remote.page, "Chapter room")).toBeVisible();
      await expect(heading(nearby.page, "Chapter room")).toBeVisible();
      expect(backend.row("callSessions")).toMatchObject({
        _id: callId,
        status: "HANDOFF_CONFIRMED",
      });

      const commits = backend.log.filter(({ name }) => name === "confirmAdultLobbyHandoff");
      expect(commits).toHaveLength(1);
      expect(commits[0]).toMatchObject({ role: "nearby", args: { callId } });
      expect(backend.log.filter(({ name }) => name === "reconcileWebHandoff")).toEqual([
        {
          role: "nearby",
          name: "reconcileWebHandoff",
          args: { callId, requestId: backend.row("childModeLocks").requestId },
        },
      ]);
      expect(backend.row("recordingHandoffs")).toMatchObject({
        callId,
        status: "COMMITTED",
        chapterId: backend.row("chapters")._id,
      });
      expect(backend.row("childModeLocks")).toMatchObject({ callId, revision: 1 });
      const receipts = rows("recordingCommandReceipts").filter(
        ({ command }) => command === "handoff",
      );
      expect(receipts).toHaveLength(1);
      expect(backend.row("handoffClosureIntents")).toMatchObject({ callId });
      expect(rows("chapterProvisionIntents")).toHaveLength(0);
      await expect.poll(() => [...backend.disconnects].sort()).toEqual(["nearby", "remote"]);
      expectNoChildMedia();
      await expectChapterDenied();

      expect(await backend.prepareChapter()).toMatchObject({ kind: "completed" });
      const media = backend.row("chapterMedia");
      expect(media).toMatchObject({ callId, chapterId: backend.row("chapters")._id });
      expect(media.supervisorIdentity).toBe(backend.joins[0].identity);
      expect(backend.row("handoffClosureIntents")).toMatchObject({
        status: "COMPLETED",
        callId,
        chapterId: media.chapterId,
        roomAbsentConfirmedAt: media.supervisorDepartedAt,
      });
      expect(media.childParticipantId).not.toBe(media.supervisorIdentity);
      expect(Number(media.preparedAt)).toBeGreaterThanOrEqual(Number(media.supervisorDepartedAt));
      for (const page of adults) {
        await page.clock.fastForward(5_000);
        await expect(button(page, "Join chapter room")).toBeVisible();
        await expect(page.getByText(/Camera and microphone stay off until/)).toBeVisible();
      }
      for (const role of ["remote", "nearby"] as const) {
        expect(backend.log).toContainEqual({ role, name: "loadChapterWaitingRoom", args: callId });
      }
      const current = backend.binding();
      expect(await chapterGrant(remote.page, current)).toMatchObject({
        status: 200,
        body: { token: media.remoteParticipantId },
      });
      expect(await chapterGrant(nearby.page, current)).toMatchObject({
        status: 200,
        body: { token: media.childParticipantId },
      });
      expect(backend.grants).toEqual([
        { role: "remote", identity: media.remoteParticipantId, roomName: media.chapterRoomName },
        { role: "nearby", identity: media.childParticipantId, roomName: media.chapterRoomName },
      ]);
      expect(rows("recordings")).toHaveLength(0);
    });

    await test.step("Join the same chapter room and acknowledge the notice on each browser", async () => {
      const media = backend.row("chapterMedia");
      const { callId } = backend.binding();
      await button(remote.page, "Join chapter room").click();
      await expect(remote.page.getByText("Private room connected", { exact: true })).toBeVisible();
      await expect(button(remote.page, "Open recording notice")).toHaveCount(0);
      expectCaptureOff();
      await button(nearby.page, "Join chapter room").click();
      await expect(nearby.page.getByText("Private room connected", { exact: true })).toBeVisible();
      await refreshBoth();
      await expectRecording("off", "Recording off", 0);
      expect(rows("chapterPresence")).toHaveLength(2);
      expect(backend.chapterJoins).toEqual([
        { role: "remote", identity: media.remoteParticipantId, participantSid: "PA_paired_remote" },
        { role: "nearby", identity: media.childParticipantId, participantSid: "PA_paired_nearby" },
      ]);
      const prematureTrack = backend.publication("nearby", "microphone");
      expect(await backend.invoke("chapterSegments:ingest", prematureTrack)).toBe(false);

      await button(remote.page, "Open recording notice").click();
      await refreshBoth();
      for (const page of adults) {
        await expect(page.getByText(/^Recording is off\. When recording starts,/)).toBeVisible();
        await expect(button(page, "Start chapter recording")).toHaveCount(0);
        await expect(setup(page)).toHaveCount(0);
      }
      await acknowledgeNotice(remote.page);
      await refreshBoth();
      await expect(nearby.page.getByText(/The other side acknowledged it/)).toBeVisible();
      await expect(button(remote.page, "Start chapter recording")).toHaveCount(0);
      expectCaptureOff();

      await acknowledgeNotice(nearby.page);
      await refreshBoth();
      for (const page of adults) {
        await expect(
          page.getByText("Both sides acknowledged the notice. Recording is off."),
        ).toBeVisible();
        await expect(recording(page)).toHaveAttribute("data-recording-can-publish", "false");
      }
      await expect(button(nearby.page, "Start chapter recording")).toHaveCount(0);
      await expect(button(remote.page, "Start chapter recording")).toBeEnabled();
      expect(backend.row("callSessions")).toMatchObject({
        _id: callId,
        status: "HANDOFF_CONFIRMED",
      });
      expectCaptureOff();
    });

    await test.step("Keep both browsers pending until all four capture streams are confirmed", async () => {
      const { callId } = backend.binding();
      const chapter = backend.row("chapters");
      await button(remote.page, "Start chapter recording").click();
      await expect(recording(remote.page)).toHaveAttribute("data-recording-phase", "starting");
      await refreshBoth();
      await expectRecording("starting", "Recording starting", 0);
      for (const page of adults) {
        await expect(recording(page)).toHaveAttribute("data-recording-can-publish", "false");
        await expect(setup(page)).toHaveCount(0);
      }
      expect(rows("chapterRecordings")).toHaveLength(1);
      expect(backend.row("chapterRecordings")).toMatchObject({
        binding: { callId, chapterId: chapter._id },
        activation: { status: "pending" },
      });
      expect(rows("chapterSegments")).toHaveLength(0);

      await backend.confirmActivation();
      await refreshBoth();
      for (const page of adults) {
        await expect(recording(page)).toHaveAttribute("data-recording-media", "waiting");
        await page.evaluate(() => window.dispatchEvent(new Event("paired:chapter-permission")));
        await expect(recording(page)).toHaveAttribute("data-recording-media", "on");
      }
      const segments = rows("chapterSegments");
      expect(segments.map(({ role, source }) => `${role}:${source}`).sort()).toEqual([
        "child:camera",
        "child:microphone",
        "remote:camera",
        "remote:microphone",
      ]);
      expect(rows("chapterSegmentEvents")).toHaveLength(4);
      expect(
        await backend.invoke("chapterSegments:ingest", backend.publication("nearby", "microphone")),
      ).toBe(true);
      expect(rows("chapterSegmentEvents")).toHaveLength(4);
      expect(rows("chapterSegments")).toHaveLength(4);
      for (const segment of segments) {
        if (segment.role === "child" && segment.source === "microphone") continue;
        await backend.confirmSegment(segment._id);
      }
      await refreshBoth();
      await expectRecording("starting", "Recording starting", 3);
      for (const page of adults) await expect(setup(page)).toHaveCount(0);
      expect(backend.row("chapters")).toMatchObject({
        _id: chapter._id,
        status: "RECORDING_STARTING",
      });

      const remaining = segments.find(
        ({ role, source }) => role === "child" && source === "microphone",
      );
      if (!remaining) throw new Error("Missing saved child microphone segment");
      await backend.confirmSegment(remaining._id);
      await refreshBoth();
      await expectRecording("recording", "Recording on", 4);
      expect(backend.row("chapters")).toMatchObject({
        _id: chapter._id,
        status: "SETUP_IN_PROGRESS",
      });
      const media = backend.row("chapterMedia");
      const { _id: recordingId } = backend.row("chapterRecordings");
      for (const segment of rows("chapterSegments")) {
        expect(segment).toMatchObject({
          recordingId,
          chapter: { callId, chapterId: chapter._id, chapterRoomName: media.chapterRoomName },
          participantSid: segment.role === "remote" ? "PA_paired_remote" : "PA_paired_nearby",
          startDispatched: true,
          observation: { phase: "active", objectKey: null, file: null },
        });
      }
      expect(backend.chapterJoins).toHaveLength(2);
    });

    await test.step("Save five ordered choices, retry one lost reply, and lock the same story", async () => {
      const { callId } = backend.binding();
      const { _id: chapterId } = backend.row("chapters");
      const categories = [
        ["character", "Character", nearby.page, "child"],
        ["setting", "Setting", remote.page, "remote"],
        ["problem", "Problem", nearby.page, "child"],
        ["tone", "Tone", remote.page, "remote"],
        ["visualFormat", "Picture style", nearby.page, "child"],
      ] as const;
      const seed: Record<string, string> = {};
      for (const [index, [category, label, actor, role]] of categories.entries()) {
        for (const page of adults) {
          await expect(setup(page)).toHaveAttribute("data-setup-call", callId);
          await expect(setup(page)).toHaveAttribute("data-setup-category", category);
          await expect(setup(page)).toHaveAttribute("data-setup-actor", role);
          if (page !== actor) await expect(setup(page).getByRole("radio")).toHaveCount(0);
        }
        const option = setup(actor).getByRole("radio").first();
        const optionId = await option.inputValue();
        const optionLabel = await option.locator("..").innerText();
        seed[category] = optionLabel;
        await option.check();
        const choose = button(actor, `Choose ${label.toLowerCase()}`);
        await choose.click();
        if (index === 0) {
          await expect(setup(actor).getByRole("alert")).toHaveText(
            "The story choices are unavailable right now. Try again in a moment.",
          );
          expect(rows("chapterSetupEvents")).toHaveLength(1);
          expect(rows("chapterSetupReceipts")).toHaveLength(1);
          await choose.click();
          await expect(
            setup(actor).getByText("Your choice was saved for both devices."),
          ).toBeVisible();
          const attempts = backend.log.filter(({ name }) => name === "changeChapterSetup");
          expect(attempts).toHaveLength(2);
          expect(attempts[0]).toEqual(attempts[1]);
        }
        await refreshBoth();
        for (const page of adults) {
          const card = setup(page).locator(`[data-category="${category}"]`);
          await expect(card).toHaveAttribute("data-chosen", "true");
          await expect(card.getByText(optionLabel, { exact: true })).toBeVisible();
        }
        expect(rows("chapterSetupEvents")).toHaveLength(index + 1);
        expect(rows("chapterSetupReceipts")).toHaveLength(index + 1);
        expect(rows("chapterSetupEvents")[index]).toMatchObject({
          callId,
          chapterId,
          category,
          optionId,
          label: optionLabel,
          role,
          kind: "seed_choice",
          sequence: index + 1,
        });
      }
      for (const page of adults)
        await expect(setup(page)).toHaveAttribute("data-setup-phase", "confirming");
      await expect(button(nearby.page, "Lock story choices")).toHaveCount(0);
      await button(remote.page, "Lock story choices").click();
      await expect(heading(remote.page, "Tell your story")).toBeVisible();
      await refreshBoth();
      for (const page of adults) {
        await expect(heading(page, "Tell your story")).toBeVisible();
        await expect(
          page.getByText("The first sample picture appears after a submitted turn."),
        ).toBeVisible();
      }
      await expect(
        remote.page.getByText("Your turn to tell the story", { exact: true }),
      ).toBeVisible();
      await expect(
        nearby.page.getByText("Your grown-up has the turn", { exact: true }),
      ).toBeVisible();
      expect(rows("chapters")).toHaveLength(1);
      expect(backend.row("chapters")).toMatchObject({ _id: chapterId, status: "STORY_ACTIVE" });
      expect(backend.row("chapterSetupStates")).toMatchObject({
        callId,
        chapterId,
        phase: "locked",
        seed,
        batonVersion: 1,
      });
      expect(backend.row("chapterBatons")).toMatchObject({
        callId,
        chapterId,
        status: "OPEN",
        holderRole: "remote",
        version: 1,
      });
      expect(rows("chapterSetupEvents").slice(5)).toMatchObject([
        { callId, chapterId, kind: "seed_lock", sequence: 6 },
        { callId, chapterId, kind: "baton_open", sequence: 7 },
      ]);
      expect(rows("chapterSetupReceipts")).toHaveLength(6);
    });

    const { turnWorker } = backend;
    let approvedPixels: number[] | undefined;
    // Two independently clocked microphone fixtures include samples on both sides of each seal.
    const tracks = [backend.syntheticTrack("remote", 0), backend.syntheticTrack("nearby", 15)];
    const rounds = [
      {
        holder: "remote",
        actor: remote.page,
        peer: nearby.page,
        peerRole: "nearby",
        advance: 30,
        startMs: 30,
        endMs: 130,
      },
      {
        holder: "nearby",
        actor: nearby.page,
        peer: remote.page,
        peerRole: "remote",
        advance: 70,
        startMs: 200,
        endMs: 375,
      },
    ] as const;
    for (const [
      index,
      { holder, actor, peer, peerRole, advance, startMs, endMs },
    ] of rounds.entries()) {
      const { track, firstSampleAtMs } = tracks[index];
      const sequence = index + 1;
      const durationMs = endMs - startMs;
      const eventsBefore = 7 + index * 5;

      await test.step(`Seal turn ${sequence} from the ${track.speaker} browser and reject the other browser`, async () => {
        await expect(button(peer, "Start speaking")).toHaveCount(0);
        expect(await sendTurnCommand(peer, backend.turnCommand(peerRole, "start"))).toEqual({
          ok: true,
          value: null,
        });
        expect(rows("chapterTurnReceipts")).toHaveLength(index * 2);
        expect(rows("chapterSetupEvents")).toHaveLength(eventsBefore);
        const turnId = backend.row("chapterBatons").currentTurnId;
        expect(backend.row("chapterBatons")).toMatchObject({
          status: "OPEN",
          holderRole: track.speaker,
          version: 1 + index * 3,
        });

        backend.advanceTurnTime(advance);
        await actor.bringToFront();
        await button(actor, "Start speaking").click();
        await expect(turns(actor).locator("[data-phase=capturing]")).toBeVisible();
        await refreshBoth();
        await expect(turns(peer).locator("[data-phase=capturing]")).toBeVisible();
        await expect(button(peer, "Submit turn")).toHaveCount(0);
        expect(rows("chapterTurns")[index]).toMatchObject({
          _id: turnId,
          sequence,
          role: track.speaker,
          state: {
            kind: "capturing",
            capture: {
              segmentId: track.segmentId,
              participantSid: track.participantSid,
              trackSid: track.trackSid,
              startOffsetMs: startMs,
            },
          },
        });
        backend.advanceTurnTime(durationMs);
        expect(await sendTurnCommand(peer, backend.turnCommand(peerRole, "submit"))).toEqual({
          ok: true,
          value: null,
        });
        await turnWorker.run();
        expect(turnWorker.seals).toHaveLength(index);
        expect(turnWorker.clips).toHaveLength(index);
        expect(rows("chapterTurnJobs")).toHaveLength(index);
        expect(rows("chapterTurnScenes")).toHaveLength(index);
        expect(rows("chapterTurnReceipts")).toHaveLength(index * 2 + 1);
        expect(rows("chapterSetupEvents")).toHaveLength(eventsBefore + 1);

        await button(actor, "Submit turn").click();
        if (index === 0) {
          await expect(button(actor, "Retry submit turn")).toBeVisible();
          expect(rows("chapterTurnJobs")).toHaveLength(1);
          expect(rows("chapterTurnReceipts")).toHaveLength(2);
          expect(rows("chapterSetupEvents")).toHaveLength(eventsBefore + 2);
          await button(actor, "Retry submit turn").click();
          const attempts = backend.log.filter(
            ({ role, name, args }) =>
              role === holder &&
              name === "changeChapterTurn" &&
              (args as ReturnType<Backend["turnCommand"]>).command === "submit",
          );
          expect(attempts).toHaveLength(2);
          expect(attempts[1]).toEqual(attempts[0]);
        }
        await expect(turns(actor).locator("[data-phase=processing]")).toBeVisible();
        await refreshBoth();
        await expect(turns(peer).locator("[data-phase=processing]")).toBeVisible();
        expect(rows("chapterTurnJobs")).toHaveLength(sequence);
        expect(rows("chapterTurnReceipts")).toHaveLength(sequence * 2);
        expect(rows("chapterSetupEvents")).toHaveLength(eventsBefore + 2);
        const job = rows("chapterTurnJobs")[index];
        expect(job).toMatchObject({
          turnId,
          chapterId: track.chapterId,
          callId: track.callId,
          status: "pending",
          attempt: 0,
          processingMode: "synthetic",
          batonVersion: 3 + index * 3,
        });
        expect(rows("chapterTurns")[index]).toMatchObject({
          state: {
            kind: "submitted",
            jobId: job._id,
            interval: {
              segmentId: track.segmentId,
              participantSid: track.participantSid,
              trackSid: track.trackSid,
              startOffsetMs: startMs,
              endOffsetMs: endMs,
            },
          },
        });
      });

      await test.step(`Process turn ${sequence} once and show its saved scene and next holder on both browsers`, async () => {
        const roles = ["remote", "nearby"] as const;
        const illustrations = await observeIllustrations(
          adults,
          sequence,
          async () => {
            await turnWorker.run(tracks, index === 0 ? sandbox.localIllustrationStore : undefined);
            await turnWorker.run();
          },
          refreshBoth,
        );

        const job = rows("chapterTurnJobs")[index];
        const saved = rows("chapterTurnScenes")[index];
        expect(turnWorker.seals).toHaveLength(sequence);
        expect(turnWorker.seals[index]).toEqual({
          status: "submitted",
          turnId: job.turnId,
          track,
          startMs,
          endMs,
          sealedBatonVersion: job.batonVersion,
          authorityRevision: backend.binding().expectedAuthorityRevision,
        });
        expect(turnWorker.clips).toHaveLength(sequence);
        const clip = turnWorker.clips[index];
        const pcm = expectedPcm(startMs, endMs, firstSampleAtMs);
        expect(clip.durationMs).toBe(durationMs);
        expect(clip.wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
        expect(clip.wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
        expect(clip.wav.readUInt32LE(24)).toBe(8_000);
        expect(clip.wav.readUInt32LE(40)).toBe(pcm.length);
        expect(clip.wav.subarray(44).equals(pcm)).toBe(true);
        expect(turnWorker.finishAttempts).toHaveLength(sequence + 1);
        expect(turnWorker.finishAttempts[1]).toEqual(turnWorker.finishAttempts[0]);
        expect(turnWorker.finishAttempts.map(({ accepted }) => accepted)).toEqual(
          Array.from({ length: sequence + 1 }, () => true),
        );

        expect(rows("chapterTurnJobs")).toHaveLength(sequence);
        expect(rows("chapterTurnScenes")).toHaveLength(sequence);
        expect(rows("chapterTurnReceipts")).toHaveLength(sequence * 2);
        expect(job).toMatchObject({
          status: "published",
          attempt: 1,
          settlements: [
            {
              outcome: "finished",
              usage: chapterTurnStages.map((stage) => ({
                stage,
                status: "succeeded",
                provider: "fixture",
                costMicros: 0,
                units: stage === "stt" ? durationMs : 1,
                unit: stage === "stt" ? "audio_ms" : "request",
              })),
            },
          ],
        });
        expect(saved).toMatchObject({
          chapterId: track.chapterId,
          turnId: job.turnId,
          version: sequence,
          source: "reviewed_sample",
          fallback: false,
        });
        expect(turnWorker.illustrationReceipts).toEqual([
          "reserve-illustration",
          "confirm-illustration",
        ]);
        const approved =
          index === 0
            ? chapterIllustrationRequests.confirm.shape.image.parse(job.illustration)
            : null;
        if (approved) {
          expect(saved.illustrationJobId).toBe(job._id);
        } else {
          expect(saved).not.toHaveProperty("illustrationJobId");
          expect(job).not.toHaveProperty("illustration");
        }
        if (index > 0) expect(saved.caption).not.toBe(rows("chapterTurnScenes")[index - 1].caption);
        expect(rows("chapterTurns")[index]).toMatchObject({
          _id: job.turnId,
          state: {
            kind: "published",
            sceneId: saved._id,
            interval: {
              segmentId: track.segmentId,
              startOffsetMs: startMs,
              endOffsetMs: endMs,
            },
          },
        });
        expect(rows("chapterTurns")).toHaveLength(sequence + 1);
        const next = rows("chapterTurns")[sequence];
        const nextRole = peerRole === "nearby" ? "child" : "remote";
        expect(next).toMatchObject({
          role: nextRole,
          sequence: sequence + 1,
          state: { kind: "open" },
        });
        expect(backend.row("chapterBatons")).toMatchObject({
          status: "OPEN",
          holderRole: nextRole,
          currentTurnId: next._id,
          sceneId: saved._id,
          version: 1 + sequence * 3,
        });
        expect(rows("chapterSetupEvents").slice(eventsBefore)).toMatchObject([
          {
            kind: "turn_started",
            sequence: eventsBefore + 1,
            turnId: job.turnId,
            role: track.speaker,
            recordingOffsetMs: startMs,
          },
          {
            kind: "turn_submitted",
            sequence: eventsBefore + 2,
            turnId: job.turnId,
            role: track.speaker,
            recordingOffsetMs: endMs,
          },
          {
            kind: "scene_published",
            sequence: eventsBefore + 3,
            turnId: job.turnId,
            sceneVersion: sequence,
          },
          { kind: "baton_passed", sequence: eventsBefore + 4, turnId: job.turnId },
          { kind: "baton_open", sequence: eventsBefore + 5, turnId: next._id, role: nextRole },
        ]);

        for (const [clientIndex, role] of roles.entries()) {
          const page = adults[clientIndex];
          const reply = illustrations[clientIndex];
          expect(reply.status()).toBe(approved ? 200 : 403);
          expect(backend.log).toContainEqual({
            role,
            name: "chapterTurns:resolveIllustration",
            args: {
              callId: track.callId,
              participantSid: backend.chapterJoins.find((join) => join.role === role)
                ?.participantSid,
              sceneVersion: sequence,
            },
          });
          await expect(turns(page).locator("[data-phase=open]")).toBeVisible();
          await expect(turns(page).locator("figcaption")).toContainText(String(saved.caption));
          if (approved) {
            expect(reply.headers()["content-type"]).toBe("image/webp");
            const { pixels, ...image } = await decodedIllustration(page);
            expect(image).toMatchObject({
              width: approved.width,
              height: approved.height,
              sha256: approved.sha256,
              byteLength: approved.byteLength,
            });
            if (approvedPixels) expect(pixels).toEqual(approvedPixels);
            else approvedPixels = pixels;
            await expect(turns(page).locator("[data-art]")).toHaveCount(0);
          } else {
            await expect(turns(page).locator("[data-art]")).toHaveAttribute(
              "data-art",
              String(saved.art),
            );
            await expect(turns(page).locator(".calls-turn-private-art")).toHaveCount(0);
          }
        }
        await expectRecording("recording", "Recording on", 4);
        await expect(button(peer, "Start speaking")).toBeVisible();
        await expect(button(actor, "Start speaking")).toHaveCount(0);
      });
    }
    const chapterId = backend.row("chapters")._id;
    const illustration = chapterIllustrationRequests.confirm.shape.image.parse(
      rows("chapterTurnJobs")[0].illustration,
    );
    if (!approvedPixels) throw new Error("Missing the decoded approved illustration");
    const pixels = approvedPixels;
    const sceneTimes = rows("chapterSetupEvents")
      .filter(({ kind }) => kind === "scene_published")
      .map(({ recordingOffsetMs }) => Number(recordingOffsetMs));
    const illustrationTime = (sceneTimes[0] + sceneTimes[1]) / 2_000;
    const expectIllustrationDenied = async () => {
      for (const { role, participantSid } of backend.chapterJoins) {
        const { page } = role === "remote" ? remote : nearby;
        await expect(
          fetchIllustration(page, {
            callId: backend.binding().callId,
            participantSid,
            sceneVersion: 1,
          }),
        ).resolves.toEqual({ status: 403, bytes: 0, location: null });
      }
    };
    const recordingId = backend.row("chapterRecordings")._id;
    const reconcile = () => backend.invoke("chapterFinalization:reconcile", { recordingId });
    const movements = () => rows("chapterCreditLedger").map(({ kind }) => kind);
    const expectNoReplay = async () => {
      expect(rows("chapterReplayPublications")).toHaveLength(0);
      for (const page of adults) expect(await vaultGrant(page, chapterId)).toBeNull();
      expect(rows("chapterPlaybackGrants")).toHaveLength(0);
    };
    const expectIncomplete = async () => {
      expect(rows("chapterReplayBoundaries")).toHaveLength(0);
      expect(rows("chapterCompositionOutbox")).toHaveLength(0);
      expect(movements()).toEqual(["RESERVE"]);
      await expectNoReplay();
    };

    await test.step("End the same chapter from the browser and fence both connections", async () => {
      const staleTurn = backend.turnCommand("remote", "start");
      backend.advanceTurnTime(4_000);
      await remote.page.bringToFront();
      await button(remote.page, "Stop recording").click();
      await expect(recording(remote.page)).toHaveAttribute("data-recording-phase", "stopping");
      await refreshBoth();
      for (const page of adults) {
        await expect(recording(page)).toHaveAttribute("data-recording-phase", "stopping");
        await expect(recording(page).locator('[role="status"][data-phase="stopping"]')).toHaveText(
          "Recording stopping",
        );
        await expect(recording(page)).toHaveAttribute("data-recording-can-publish", "false");
        await expect(button(page, "Start speaking")).toHaveCount(0);
        await expect(button(page, "Stop recording")).toHaveCount(0);
        expect((await chapterGrant(page, backend.binding())).status).toBe(403);
      }
      for (const command of [staleTurn, backend.turnCommand("remote", "start")]) {
        expect(await sendTurnCommand(remote.page, command)).toEqual({ ok: true, value: null });
      }
      expect(rows("chapterTurns")).toHaveLength(3);
      expect(rows("chapterTurnJobs")).toHaveLength(2);
      expect(rows("chapterTurnScenes")).toHaveLength(2);
      expect(backend.row("callSessions")).toMatchObject({ status: "ENDING", open: true });
      expect(backend.row("chapters")).toMatchObject({ status: "FINALIZING" });
      expect(backend.row("chapterRecordings")).toMatchObject({ phase: "stopping" });
      expect(rows("chapterSegments")).toHaveLength(4);
      expect(await reconcile()).toBe("waiting_teardown");
      await expectIncomplete();
      await expectIllustrationDenied();
    });

    const trackResults: Awaited<ReturnType<typeof stopTrack>>[] = [];
    await test.step("Reconcile out-of-order room, revocation, and track-stop evidence", async () => {
      const { _id: intentId, roomSid } = backend.row("chapterShutdownIntents");
      const room = await backend.invoke<{ intentId: string; attempt: number } | null>(
        "chapterShutdown:claim",
        { intentId },
      );
      if (!room) throw new Error("Missing room shutdown claim");
      expect(await backend.invoke("chapterShutdown:heartbeat", room)).toMatchObject({
        binding: { roomSid, chapterId, callId: backend.binding().callId },
      });
      await backend.invoke("chapterShutdown:settle", { ...room, roomAbsent: true });
      const absence = structuredClone(backend.row("chapterShutdownIntents"));
      expect(absence).toMatchObject({
        status: "COMPLETED",
        roomAbsentConfirmedAt: expect.any(Number),
      });
      await backend.invoke("chapterShutdown:settle", { ...room, roomAbsent: true });
      expect(backend.row("chapterShutdownIntents")).toEqual(absence);
      expect(await reconcile()).toBe("waiting_teardown");
      expect(backend.row("callSessions")).toMatchObject({ status: "ENDING", open: true });

      const revocation = await backend.invoke<{
        recordingId: string;
        requestId: string;
        attempt: number;
      } | null>("chapterRecording:claimRevocationLease", { recordingId });
      if (!revocation) throw new Error("Missing participant revocation claim");
      const outcome = { kind: "confirmed" };
      await backend.invoke("chapterRecording:settleRevocationResult", {
        ...revocation,
        attempt: revocation.attempt - 1,
        outcome,
      });
      expect(backend.row("chapterRecordings").revocation).toMatchObject({ status: "running" });
      await backend.invoke("chapterRecording:settleRevocationResult", { ...revocation, outcome });
      expect(backend.row("chapterRecordings").revocation).toMatchObject({ status: "confirmed" });

      const segments = structuredClone(rows("chapterSegments")).reverse();
      expect(segments.map(({ role, source }) => `${role}/${source}`).sort()).toEqual([
        "child/camera",
        "child/microphone",
        "remote/camera",
        "remote/microphone",
      ]);
      for (const [index, segment] of segments.entries()) {
        const microphone = tracks.find(({ track }) => track.segmentId === segment._id);
        if (segment.source === "microphone" && !microphone) {
          throw new Error("Missing paired microphone sample clock");
        }
        trackResults.push(
          await stopTrack(
            backend,
            sandbox,
            segment,
            index,
            microphone?.firstSampleAtMs ?? index * 20,
          ),
        );
        if (index < 3) {
          expect(await reconcile()).toBe("waiting_teardown");
          expect(backend.row("callSessions")).toMatchObject({ status: "ENDING", open: true });
          expect(backend.row("chapterRecordings")).toMatchObject({ phase: "stopping" });
          await expectIncomplete();
        }
      }
      expect(backend.row("chapterRecordings")).toMatchObject({
        _id: recordingId,
        phase: "stopped",
      });
      await refreshBoth();
      await expectRecording("stopped", "Recording stopped", 0);
      expect(await reconcile()).toBe("ended");
      expect(backend.row("callSessions")).toMatchObject({ status: "ENDED", open: false });
      expect(await reconcile()).toBe("recovering");
      expect(backend.row("chapters")).toMatchObject({ _id: chapterId, status: "RECOVERING" });
      await expectIncomplete();
    });

    await test.step("Require all four verified tracks before sealing the ledger and queuing composition", async () => {
      const inputs = [];
      for (const [index, track] of trackResults.entries()) {
        inputs.push(await verifyTrack(backend, sandbox, track));
        if (index < 3) {
          expect(await reconcile()).toBe("recovering");
          await expectIncomplete();
        }
      }
      expect(await Promise.all([reconcile(), reconcile()])).toEqual(["stopped", "ignored"]);
      const boundary = structuredClone(backend.row("chapterReplayBoundaries"));
      const events = rows("chapterSetupEvents").map(
        ({ _id, _creationTime, label, createdAt, idempotencyKey, ...event }) =>
          Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)),
      );
      expect(events).toHaveLength(19);
      expect(events.slice(-2)).toMatchObject([
        { sequence: 18, kind: "turn_cancelled" },
        { sequence: 19, kind: "baton_locked", reason: "closed" },
      ]);
      const { version: callVersion, authorityRevision } = backend.row("callSessions");
      const { version: recordingVersion, startedAt, stoppedAt } = backend.row("chapterRecordings");
      expect(boundary).toMatchObject({
        callId: backend.binding().callId,
        chapterId,
        recordingId,
        callVersion,
        authorityRevision,
        recordingVersion,
        startedAt,
        stoppedAt,
        ledger: {
          setupId: backend.row("chapterSetupStates")._id,
          authorityRevision: backend.row("chapterRecordings").startAuthorityRevision,
          closedSequence: 19,
        },
      });
      expect((boundary.ledger as { events: unknown }).events).toEqual(events);
      expect(boundary.inputs).toEqual(expect.arrayContaining(inputs));
      expect(boundary.inputs).toHaveLength(4);
      expect(backend.row("chapters")).toMatchObject({
        _id: chapterId,
        status: "STOPPED",
        version: boundary.chapterVersion,
      });
      const enqueue = structuredClone(backend.row("chapterCompositionOutbox"));
      expect(enqueue).toMatchObject({
        chapterId,
        boundaryId: boundary._id,
        kind: "COMPOSE_REPLAY",
        status: "PENDING",
        manifestVersion: 1,
        idempotencyKey: `compose:${chapterId}:1`,
        attempt: 0,
      });
      expect(movements()).toEqual(["RESERVE", "CONSUME"]);
      expect(backend.row("chapterCreditAccounts")).toMatchObject({ reserved: 0, consumed: 1 });
      expect(
        rows("auditLogs").filter(({ action }) => action === "chapter.call.ended"),
      ).toHaveLength(1);
      expect(await reconcile()).toBe("ignored");
      expect(backend.row("chapterReplayBoundaries")).toEqual(boundary);
      expect(backend.row("chapterCompositionOutbox")).toEqual(enqueue);
      expect(movements()).toEqual(["RESERVE", "CONSUME"]);
      await expectNoReplay();
    });
    const replay =
      await test.step("Publish the verified replay of the same paired chapter", async () => {
        const { publication, video, evidence } = await verifyPairedReplay(
          backend,
          sandbox,
          expectNoReplay,
          illustration,
        );
        const grant = await vaultGrant(remote.page, chapterId);
        expect(grant).not.toBeNull();
        if (!grant) throw new Error("Authorized adult could not obtain a playback grant");
        expect(await vaultGrant(remote.page, chapterId)).toEqual(grant);
        expect(backend.row("chapterPlaybackGrants")).toMatchObject({
          _id: grant.grantId,
          expiresAt: grant.expiresAt,
          chapterId,
          chapterVersion: publication.chapterVersion,
          publicationId: publication._id,
        });
        const request = { chapterId, grantId: grant.grantId, resource: "video" };
        expect(await backend.invoke("chapterVault:authorizePlayback", request, "remote")).toEqual(
          video,
        );
        expect(
          await backend.invoke("chapterVault:authorizePlayback", request, "nearby"),
        ).toBeNull();
        await test.info().attach("verified replay measurements", {
          contentType: "application/json",
          body: JSON.stringify(evidence, null, 2),
        });
        return { publication, video, evidence, grant };
      });
    await test.step("Deny a missing or copied replay grant before Library playback", async () => {
      const base = "/api/replay/" + chapterId;
      await expect(
        fetchReplay(nearby.page, base + "/video", { range: "bytes=0-31" }),
      ).resolves.toMatchObject({
        status: 403,
        bytes: [],
        contentRange: null,
        location: null,
      });
      const [cookie] = (
        await remote.page.context().cookies(assets.backend.origin + base + "/video")
      ).filter(({ name }) => name === "st_playback");
      expect(cookie).toMatchObject({
        value: replay.grant.grantId,
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
        path: base + "/",
      });
      await nearby.page.context().addCookies([cookie]);
      try {
        await expect(
          fetchReplay(nearby.page, base + "/video", { range: "bytes=0-31" }),
        ).resolves.toMatchObject({
          status: 403,
          bytes: [],
          contentRange: null,
          location: null,
        });
        await expect(
          fetchReplay(nearby.page, base + "/played", { method: "POST" }),
        ).resolves.toMatchObject({
          status: 403,
          bytes: [],
        });
      } finally {
        await nearby.page.context().clearCookies({ name: "st_playback" });
      }
      expect(rows("replayUsageTransfers")).toHaveLength(0);
      expect(backend.row("chapters")).not.toHaveProperty("firstReplayReportedAt");
    });
    const played =
      await test.step("Open the saved chapter in Library and play the private video and captions", () =>
        playFromLibrary(remote, backend, sandbox, replay, pixels, illustrationTime));
    await test.step("Keep the first playback report idempotent and deny the saved grant after revocation", () =>
      verifyReplayRevocation(remote.page, backend, replay, played));
    await test.step("Quarantine the paired chapter and physically purge its private copies", async () => {
      const keys = [
        illustration.key,
        ...trackResults.map(({ manifest }) => manifest.objectKey),
        ...rows("chapterCompositionWrites").map(({ objectKey }) => String(objectKey)),
      ];
      const owner = await client(browser, "owner", assets, backend, contexts);
      await owner.page.bringToFront();
      await owner.page.goto(assets.backend.origin + "/app/calls");
      await button(owner.page, "Register this browser").click();
      await expect(
        owner.page.getByText("This browser is registered for calls", { exact: false }),
      ).toBeVisible();
      const base = `/api/replay/${chapterId}/video`;
      const mid = Math.floor(replay.evidence.videoBytes / 2);
      await owner.page.goto(assets.backend.origin + "/app/library/" + chapterId);
      const ownerGrant = await vaultGrant(owner.page, chapterId);
      if (!ownerGrant) throw new Error("Missing owner playback grant");
      expect(ownerGrant.grantId !== replay.grant.grantId).toBe(true);
      const range = `bytes=${mid - 1}-${mid}`;
      const seek = `bytes=${mid + 1}-${mid + 32}`;
      const ownerPlayback = { session: assets.backend.sessions.owner, grantId: ownerGrant.grantId };
      const fetchRange = (bytes: string) =>
        fetchOwnerReplayRange(owner.page, base, bytes, ownerPlayback);
      await expect(fetchRange(range)).resolves.toMatchObject({
        status: 206,
        bytes: [expect.any(Number), expect.any(Number)],
        contentRange: `bytes ${mid - 1}-${mid}/${replay.evidence.videoBytes}`,
        location: null,
      });

      await button(owner.page, "Delete chapter").click();
      await button(owner.page, "Confirm deletion").click();
      await expect(
        owner.page.getByText("Deletion requested. Playback is now blocked."),
      ).toBeVisible();
      const deletion = backend.row("chapterDeletionRequests");
      expect(deletion).toMatchObject({
        chapterId,
        status: "quarantined",
      });
      expect(Number(deletion.createdAt)).toBeLessThan(ownerGrant.expiresAt);
      expect(backend.row("chapters")).toMatchObject({ _id: chapterId, status: "DELETING" });
      await test.step("Deny a fresh playback session during persisted quarantine", async () => {
        const savedGrants = structuredClone(rows("chapterPlaybackGrants"));
        await verifyOwnerReplayIssuanceDenied(owner.page, chapterId, ownerPlayback);
        expect(rows("chapterPlaybackGrants")).toEqual(savedGrants);
      });
      await test.step("Deny a repeat range and disjoint seek with the original credentials", async () => {
        for (const bytes of [range, seek]) {
          await expect(fetchRange(bytes)).resolves.toMatchObject({
            status: 403,
            bytes: [],
            contentRange: null,
            location: null,
          });
        }
      });
      await test.step("Purge and reconcile private storage and saved chapter state", async () => {
        // The live chapter illustration had already been denied during finalization.
        await expectIllustrationDenied();
        await verifyPhysicalPurge(
          backend,
          sandbox,
          keys,
          illustration.key,
          trackResults.map(({ manifest }) => manifest),
        );
        expect(backend.row("chapters")).toMatchObject({ _id: chapterId, status: "DELETED" });
        for (const table of ["chapterTurnScenes", "chapterTurnJobs", "chapterReplayPublications"]) {
          expect(rows(table)).toEqual([]);
        }
        expect(owner.unexpected).toEqual([]);
      });
    });
    expect([...remote.unexpected, ...nearby.unexpected, ...backend.errors]).toEqual([]);
  } finally {
    releaseReads?.();
    try {
      await Promise.allSettled(contexts.map((context) => context.close()));
    } finally {
      await sandbox.close();
    }
  }
});

async function vaultGrant(page: Page, chapterId: string) {
  return page.evaluate(async (id): Promise<{ grantId: string; expiresAt: number } | null> => {
    const response = await fetch("/api/replay/" + id + "/session", {
      method: "POST",
    });
    if (response.status === 403) return null;
    if (!response.ok) throw new Error("Synthetic Vault request failed");
    const { playbackId: grantId, expiresAt } = await response.json();
    return { grantId, expiresAt };
  }, chapterId);
}

async function acknowledgeNotice(page: Page) {
  await page.getByText(/^Recording is off\. When recording starts,/).scrollIntoViewIfNeeded();
  await button(page, "I heard the notice read aloud").click();
  await button(page, "I understand the notice").click();
  await expect(
    page.getByText(/You acknowledged the notice|Both sides acknowledged the notice/),
  ).toBeVisible();
}
