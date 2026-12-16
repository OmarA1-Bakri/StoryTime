import type { ChildModeReturnPayload } from "@storytime/validators/src/recentAuth";
import { useQuery } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { useEffect, useState } from "react";
import { BackHandler, StatusBar, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AdultReverificationError } from "../../lib/adultReverification";
import type { ChildModeGateState, ChildModeLock } from "../../lib/childMode";
import {
  createCallRequestId,
  isCallStatus,
  isTerminalStatus,
  type CallId,
} from "../../lib/foregroundCalls";
import {
  AdultReverificationProvider,
  useAdultReverification,
} from "../profile/AdultReverification";
import { SetupQueryBoundary } from "../profile/SetupControls";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { Text } from "../ui/Text";
import { palettes, PaletteContext } from "../ui/theme";
import { ChapterEntryPanel } from "./ChapterEntryPanel";

type AuthorizeReturn = (lock: ChildModeLock, canSend: () => void) => Promise<void>;
type ReturnToAdult = (authorize: AuthorizeReturn) => Promise<void>;
type MutateReturn = (
  payload: ChildModeReturnPayload & { recentAuthProof: string },
  canSend: () => void,
) => Promise<void>;
type StopChapter = (lock: ChildModeLock) => Promise<void>;
const childCallQuery = makeFunctionReference<"query", { callId: CallId }, unknown>(
  "childMode:call",
);

export function ChildModeGate({
  state,
  account,
  retry,
  returnToAdult,
  mutateReturn,
  stopChapter,
}: {
  state: ChildModeGateState;
  account?: string;
  retry?: () => void;
  returnToAdult?: ReturnToAdult;
  mutateReturn?: MutateReturn;
  stopChapter?: StopChapter;
}) {
  useEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => back.remove();
  }, []);

  if (state.kind === "child" && account && !state.lock.canReturn) {
    return (
      <PaletteContext.Provider value={palettes.night}>
        <SafeAreaView style={styles.chapter}>
          <StatusBar barStyle="light-content" />
          <Text variant="title" accessibilityRole="header">
            Family chapter
          </Text>
          <ChildChapter
            key={state.lock.lockId}
            account={account}
            lock={state.lock}
            stopChapter={stopChapter}
          />
        </SafeAreaView>
      </PaletteContext.Provider>
    );
  }

  return (
    <Screen>
      <Text variant="title" accessibilityRole="header">
        Family chapter
      </Text>
      {state.kind === "child" && state.lock.canReturn && returnToAdult && mutateReturn ? (
        <AdultReverificationProvider key={state.lock.lockId}>
          <AdultReturn returnToAdult={returnToAdult} mutateReturn={mutateReturn} />
        </AdultReverificationProvider>
      ) : state.kind === "unavailable" ? (
        <>
          <Text accessibilityLiveRegion="assertive">
            StoryTime couldn’t confirm access on this phone. Reconnect to check again.
          </Text>
          {retry ? <Button onPress={retry}>Check again</Button> : null}
        </>
      ) : (
        <Text accessibilityLiveRegion="polite">
          {state.kind === "pending"
            ? "Checking the handoff. Keep the phone with the nearby grown-up for now."
            : "Checking access on this phone…"}
        </Text>
      )}
    </Screen>
  );
}

function ChildChapter({
  account,
  lock,
  stopChapter,
}: {
  account: string;
  lock: ChildModeLock;
  stopChapter?: StopChapter;
}) {
  return (
    <SetupQueryBoundary message="StoryTime couldn’t check the chapter on this phone.">
      <ChildChapterEntry account={account} lock={lock} stopChapter={stopChapter} />
    </SetupQueryBoundary>
  );
}

function ChildChapterEntry({
  account,
  lock,
  stopChapter,
}: {
  account: string;
  lock: ChildModeLock;
  stopChapter?: StopChapter;
}) {
  const callId = lock.callId as CallId;
  const call = useQuery(childCallQuery, { callId });
  if (call === undefined) {
    return <Text accessibilityLiveRegion="polite">Checking this chapter…</Text>;
  }
  if (
    call === null ||
    typeof call !== "object" ||
    !("status" in call) ||
    !isCallStatus(call.status) ||
    Object.keys(call).length !== 1
  ) {
    return (
      <Text accessibilityLiveRegion="assertive">StoryTime couldn’t confirm this chapter.</Text>
    );
  }
  if (isTerminalStatus(call.status)) {
    return (
      <Text accessibilityLiveRegion="polite">Checking that the chapter has ended safely…</Text>
    );
  }
  const ending = call.status === "ENDING";
  const active = call.status === "ACTIVE" || call.status === "RECONNECTING" || ending;
  if (!active && call.status !== "HANDOFF_CONFIRMED") {
    return (
      <Text accessibilityLiveRegion="assertive">StoryTime couldn’t confirm this chapter.</Text>
    );
  }
  return (
    <View style={styles.entry}>
      {call.status === "HANDOFF_CONFIRMED" && stopChapter ? (
        <StopPreparingChapter stop={() => stopChapter(lock)} />
      ) : null}
      <ChapterEntryPanel
        account={account}
        callId={callId}
        enabled
        locked
        active={active}
        ending={ending}
      />
    </View>
  );
}

function StopPreparingChapter({ stop }: { stop: () => Promise<void> }) {
  const [request, setRequest] = useState<"ready" | "sending" | "sent" | "failed">("ready");
  async function requestStop() {
    if (request === "sending") return;
    setRequest("sending");
    try {
      await stop();
      setRequest("sent");
    } catch {
      setRequest("failed");
    }
  }

  return (
    <View style={styles.stop}>
      <Button
        tone="secondary"
        loading={request === "sending"}
        loadingLabel="Requesting a stop…"
        onPress={() => void requestStop()}
      >
        End the chapter
      </Button>
      {request === "sent" ? (
        <Text accessibilityLiveRegion="polite">Stop requested. Checking the chapter.</Text>
      ) : null}
      {request === "failed" ? (
        <Text accessibilityLiveRegion="assertive">
          StoryTime couldn’t confirm the stop. Check the chapter or ask the other grown-up for help.
        </Text>
      ) : null}
    </View>
  );
}

function AdultReturn({
  returnToAdult,
  mutateReturn,
}: {
  returnToAdult: ReturnToAdult;
  mutateReturn: MutateReturn;
}) {
  const { runWithProof } = useAdultReverification();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function verify() {
    setBusy(true);
    setFailure(null);
    try {
      await returnToAdult(async (lock, canSend) => {
        const payload = {
          lockId: lock.lockId,
          expectedRevision: lock.revision,
          requestId: createCallRequestId(),
        };
        await runWithProof({ action: "childMode:returnToAdult", payload }, (recentAuthProof) =>
          mutateReturn({ ...payload, recentAuthProof }, canSend),
        );
      });
    } catch (error) {
      if (error instanceof AdultReverificationError) {
        if (error.code !== "reverification_cancelled") setFailure(error.message);
      } else {
        setFailure("StoryTime couldn’t confirm adult access. Wait a moment, then verify again.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Text>This chapter has ended. A grown-up can verify their account to return.</Text>
      {failure ? <Text accessibilityLiveRegion="assertive">{failure}</Text> : null}
      <Button loading={busy} loadingLabel="Verifying adult access…" onPress={() => void verify()}>
        Return to adult mode
      </Button>
    </>
  );
}

const styles = StyleSheet.create({
  chapter: { flex: 1, paddingHorizontal: 20, gap: 12, backgroundColor: palettes.night.background },
  entry: { flex: 1, gap: 12 },
  stop: { gap: 8 },
});
