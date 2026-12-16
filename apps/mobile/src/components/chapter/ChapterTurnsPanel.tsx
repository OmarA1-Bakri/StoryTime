import { useAuth } from "@clerk/expo";
import { makeFunctionReference } from "convex/server";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AccessibilityInfo, Platform, StyleSheet, View } from "react-native";
import {
  chapterTurnActions,
  chapterTurnNow,
  chapterTurnSecondsLeft,
  createChapterTurnsCoordinator,
  type ChapterTurnAddress,
  type ChapterTurnCommand,
  type ChapterTurnRequest,
  type ChapterTurnView,
  type ChapterTurnsState,
} from "../../lib/chapterTurns";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { chapterSandboxEnabled, chapterSessionClient } from "./chapterSessionClient";
import { PrivateChapterIllustration } from "./PrivateChapterIllustration";

const readTurns = makeFunctionReference<"query", ChapterTurnAddress, unknown>("chapterTurns:read");
const commandTurn = makeFunctionReference<"mutation", ChapterTurnRequest, unknown>(
  "chapterTurns:command",
);
const refreshIntervalMs = 1_500;
const actionLabels: Record<ChapterTurnCommand, string> = {
  start: "Start speaking turn",
  cancel: "Cancel turn",
  submit: "Submit this turn",
  pass: "Pass the turn",
  continue: "Continue for up to 5 minutes",
  pause: "Pause and save",
  ending: "Create an ending",
  end: "End now",
};

type TurnScope = ChapterTurnAddress & {
  role: ChapterTurnView["role"];
  authorityRevision: number;
  lockedChapterVersion: number;
};

export function ChapterTurnsPanel(scope: TurnScope) {
  const auth = useAuth();
  if (!chapterSandboxEnabled()) return <Text>Story turns are unavailable in this build.</Text>;
  if (!auth.isLoaded) return <Text accessibilityLiveRegion="polite">Checking story access…</Text>;
  if (!auth.isSignedIn)
    return <Text accessibilityLiveRegion="polite">Story access is closed.</Text>;
  return <ChapterTurnsSession {...scope} auth={auth} />;
}

function ChapterTurnsSession({
  callId,
  participantSid,
  authorityRevision,
  lockedChapterVersion,
  role,
  auth,
}: TurnScope & { auth: ReturnType<typeof useAuth> }) {
  const palette = useContext(PaletteContext);
  const { sessionId, userId, getToken } = auth;
  const authRef = useRef(auth);
  authRef.current = auth;
  const coordinator = useMemo(
    () =>
      createChapterTurnsCoordinator({
        address: { callId, participantSid },
        authorityRevision,
        lockedChapterVersion,
        role,
        async read(args, signal) {
          const client = await chapterSessionClient(authRef.current, signal);
          return client ? client.query(readTurns, args) : null;
        },
        async command(args, signal) {
          const client = await chapterSessionClient(authRef.current, signal);
          return client ? client.mutation(commandTurn, args) : null;
        },
      }),
    [authorityRevision, callId, lockedChapterVersion, participantSid, role, sessionId, userId],
  );
  const state = useSyncExternalStore(coordinator.subscribe, coordinator.getState);
  useLayoutEffect(() => {
    void coordinator.open();
    const timer = setInterval(() => void coordinator.refresh(), refreshIntervalMs);
    return () => {
      clearInterval(timer);
      coordinator.close();
    };
  }, [coordinator]);

  return (
    <View
      style={[styles.page, { backgroundColor: palette.background, borderColor: palette.border }]}
    >
      <Text variant="title" style={styles.title}>
        Story together
      </Text>
      {state.access.kind === "ready" ? (
        <LiveTurn
          access={state.access}
          participantSid={participantSid}
          auth={{ sessionId, userId, getToken }}
          pending={state.pending}
          retry={state.retry}
          onCommand={coordinator.send}
          onRefresh={coordinator.refresh}
        />
      ) : state.access.kind === "loading" ? (
        <Text accessibilityLiveRegion="polite">Opening the storybook…</Text>
      ) : (
        <>
          <Text accessibilityLiveRegion="polite">
            {state.access.kind === "denied"
              ? "Story turns are unavailable on this connection."
              : "The storybook could not load. Check the connection and try again."}
          </Text>
          <Button tone="secondary" onPress={() => void coordinator.refresh()}>
            Check story turns again
          </Button>
        </>
      )}
    </View>
  );
}

function LiveTurn({
  access,
  participantSid,
  auth,
  pending,
  retry,
  onCommand,
  onRefresh,
}: {
  access: Extract<ChapterTurnsState["access"], { kind: "ready" }>;
  participantSid: string;
  auth: Pick<ReturnType<typeof useAuth>, "sessionId" | "userId" | "getToken">;
  pending: ChapterTurnCommand | null;
  retry: ChapterTurnCommand | null;
  onCommand: (action: ChapterTurnCommand) => Promise<void>;
  onRefresh: () => Promise<void> | undefined;
}) {
  const { view, timing } = access;
  const [, setClock] = useState(chapterTurnNow);
  const { phase } = view;
  useEffect(() => {
    if (phase !== "open" && phase !== "capturing" && phase !== "checkpoint") return;
    const timer = setInterval(() => setClock(chapterTurnNow()), 250);
    return () => clearInterval(timer);
  }, [phase]);

  const now = chapterTurnNow();
  const seconds = chapterTurnSecondsLeft(timing, now);
  const actions = chapterTurnActions(view, timing, now);
  const mine = view.role === view.holder;
  const speaker = view.holder === "child" ? "The child" : "The other grown-up";
  const hardEnd = now >= timing.hardEndAt;
  const checking = seconds === 0 || (phase === "checkpoint" && hardEnd);
  const status = turnStatus(view, mine, speaker, checking);
  const caption = view.scene?.caption;
  const timer =
    seconds === null
      ? null
      : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

  const announced = useRef<{ status: string; caption: string | undefined }>(null);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    const previous = announced.current;
    announced.current = { status, caption };
    const message = [
      previous?.status !== status ? status : null,
      previous?.caption !== caption ? caption : null,
    ]
      .filter(Boolean)
      .join(". ");
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }, [caption, status]);

  return (
    <>
      <Text variant="label" accessibilityRole="header" accessibilityLiveRegion="polite">
        {status}
      </Text>
      {seconds !== null && seconds > 0 && (view.phase === "open" || view.phase === "capturing") ? (
        <Text variant="label" accessibilityLabel={`${seconds} seconds left for this turn`}>
          {timer} left
        </Text>
      ) : null}
      {pending ? <Text accessibilityLiveRegion="polite">Sending your request…</Text> : null}
      {retry ? (
        <Text accessibilityLiveRegion="assertive">
          We couldn’t confirm your request.{" "}
          {actions.includes(retry)
            ? "You can try that request again."
            : "Checking the chapter’s status."}
        </Text>
      ) : null}
      {actions
        .filter((action) => retry === null || action === retry)
        .map((action) => (
          <Button
            key={action}
            tone={
              action === "end"
                ? "danger"
                : action === "start" || action === "submit" || action === "continue"
                  ? "primary"
                  : "secondary"
            }
            loading={pending === action}
            loadingLabel="Sending…"
            disabled={pending !== null}
            onPress={() => void onCommand(action)}
          >
            {retry === action ? `Try again · ${actionLabels[action]}` : actionLabels[action]}
          </Button>
        ))}
      {checking && (phase === "open" || phase === "capturing" || phase === "checkpoint") ? (
        <Button tone="secondary" onPress={() => void onRefresh()}>
          Check chapter status
        </Button>
      ) : null}
      <PrivateChapterIllustration view={view} participantSid={participantSid} auth={auth}>
        {view.scene ? (
          <Text style={styles.caption} accessibilityLiveRegion="polite">
            {view.scene.caption}
          </Text>
        ) : (
          <Text>
            {phase === "locked"
              ? "No story scene yet."
              : "Your first scene appears after someone submits a turn."}
          </Text>
        )}
      </PrivateChapterIllustration>
    </>
  );
}

function turnStatus(view: ChapterTurnView, mine: boolean, speaker: string, expired: boolean) {
  switch (view.phase) {
    case "open":
      return expired
        ? "Turn time is up. Checking what comes next…"
        : mine
          ? "It’s your turn"
          : `${speaker} has the turn`;
    case "capturing":
      return expired
        ? "Speaking time is up. Checking what comes next…"
        : mine
          ? "Tell the next part of the story"
          : `${speaker} is telling the story`;
    case "processing":
      return "Turning the page…";
    case "checkpoint":
      if (expired) return "Time is up. Checking the chapter’s status…";
      return view.role === "remote"
        ? "Time to decide what happens next"
        : "Waiting for your grown-up…";
    case "locked":
      return "Story turns are on hold.";
  }
}

const styles = StyleSheet.create({
  page: { borderWidth: 1, borderRadius: 22, padding: 14, gap: 10 },
  title: { fontSize: 26, lineHeight: 32 },
  caption: { fontSize: 20, lineHeight: 28, fontWeight: "600" },
});
