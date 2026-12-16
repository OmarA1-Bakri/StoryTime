import { makeFunctionReference } from "convex/server";
import { Link, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, Platform } from "react-native";
import { readContinuationPreview, type ContinuationRequest } from "../../lib/chapterContinuation";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { useVaultContinuationAccess, useVaultQuery, VaultLoading } from "./VaultRoute";

const previewQuery = makeFunctionReference<"query", { chapterId: string }, unknown>(
  "chapterContinuation:preview",
);
const startMutation = makeFunctionReference<"mutation", ContinuationRequest, unknown>(
  "chapterContinuation:start",
);

type Access = NonNullable<ReturnType<typeof useVaultContinuationAccess>>;

export function ChapterContinuation({
  chapterId,
  children,
}: {
  chapterId: string;
  children?: ReactNode;
}) {
  const access = useVaultContinuationAccess();
  const [reviewing, setReviewing] = useState(false);
  if (!access) return <>{children}</>;

  return reviewing ? (
    <ContinuationReview
      key={chapterId}
      access={access}
      chapterId={chapterId}
      close={() => setReviewing(false)}
    />
  ) : (
    <>
      {children}
      <Button tone="secondary" onPress={() => setReviewing(true)}>
        Continue adventure
      </Button>
    </>
  );
}

type ReviewState =
  | { kind: "confirm" | "submitting" | "stale" | "previous" | "conflict" }
  | { kind: "retry" | "denied"; message: string };

function ContinuationReview({
  access,
  chapterId,
  close,
}: {
  access: Access;
  chapterId: string;
  close: () => void;
}) {
  const { client, requests, refresh } = access;
  const args = useMemo(() => ({ chapterId }), [chapterId]);
  const preview = useVaultQuery(client, previewQuery, args, readContinuationPreview);
  const [state, setState] = useState<ReviewState>({ kind: "confirm" });
  const router = useRouter();
  const active = useRef<object | null>(null);
  const busy = useRef(false);
  useLayoutEffect(
    () => () => {
      active.current = null;
    },
    [],
  );
  useFocusEffect(
    useCallback(() => {
      active.current = {};
      function invalidate() {
        active.current = null;
      }
      const change = AppState.addEventListener("change", (next) => {
        if (next !== "active") invalidate();
      });
      const blur = Platform.OS === "android" ? AppState.addEventListener("blur", invalidate) : null;
      return () => {
        invalidate();
        change.remove();
        blur?.remove();
      };
    }, []),
  );

  async function confirm(expectedChapterNumber: number) {
    const session = active.current;
    const isActive = () =>
      session !== null && active.current === session && AppState.currentState === "active";
    if (busy.current || !isActive() || requests.pending(chapterId) !== pending) return;

    busy.current = true;
    setState({ kind: "submitting" });
    const result = await requests.start({
      chapterId,
      expectedChapterNumber,
      isActive,
      mutate: (request) => client.mutation(startMutation, request),
    });
    if (!isActive()) return;
    if (result.kind === "started") {
      router.replace("/(adult)/calls");
      return;
    }
    busy.current = false;
    setState(
      result.kind === "ignored"
        ? { kind: "retry", message: "A call request is still pending. Try again or check Calls." }
        : result,
    );
  }

  const pending = requests.pending(chapterId);
  let content: ReactNode;
  if (state.kind === "submitting") {
    return <VaultLoading>Requesting a new family call…</VaultLoading>;
  }
  if (state.kind === "conflict" || requests.conflicted(chapterId)) {
    content = (
      <Text accessibilityRole="alert">
        This call request conflicts with an existing request. Check Calls for its status.
      </Text>
    );
  } else if (state.kind === "stale" || state.kind === "denied") {
    content = (
      <>
        <Text accessibilityRole="alert">
          {state.kind === "denied"
            ? state.message
            : "The chapter changed. Review the latest preview."}
        </Text>
        <Button tone="secondary" onPress={refresh}>
          Refresh continuation preview
        </Button>
      </>
    );
  } else if (
    pending &&
    preview.kind === "ready" &&
    preview.value &&
    preview.value.nextChapterNumber > pending.expectedChapterNumber
  ) {
    content = (
      <>
        <Text accessibilityRole="alert">
          The preview changed. Retry the original request for chapter{" "}
          {pending.expectedChapterNumber} or check Calls.
        </Text>
        <Button onPress={() => void confirm(pending.expectedChapterNumber)}>
          Retry call request
        </Button>
      </>
    );
  } else if (
    state.kind === "previous" ||
    (pending &&
      preview.kind === "ready" &&
      pending.expectedChapterNumber !== preview.value?.nextChapterNumber)
  ) {
    content = (
      <Text accessibilityRole="alert">
        The preview changed while a call request was pending. Check Calls for that request.
      </Text>
    );
  } else if (preview.kind === "loading") {
    content = <VaultLoading>Loading the next chapter preview…</VaultLoading>;
  } else if (preview.kind === "error") {
    content = (
      <>
        <Text accessibilityRole="alert">The continuation preview couldn’t load.</Text>
        <Button tone="secondary" onPress={refresh}>
          Retry preview
        </Button>
      </>
    );
  } else if (preview.kind !== "ready" || !preview.value) {
    content = <Text accessibilityRole="alert">This chapter is unavailable to continue.</Text>;
  } else {
    const { chapterNumber, nextChapterNumber, title, summary } = preview.value;
    content = (
      <>
        <Text variant="label" accessibilityRole="header">
          Continue to chapter {nextChapterNumber}?
        </Text>
        <Text>{title}</Text>
        <Text>
          From chapter {chapterNumber}. {summary}
        </Text>
        <Text>
          This sends a new call request to the same adult. Child handoff and recording require
          separate approval during the new call.
        </Text>
        {state.kind === "retry" ? <Text accessibilityRole="alert">{state.message}</Text> : null}
        <Button onPress={() => void confirm(nextChapterNumber)}>
          {pending ? "Retry call request" : "Request new family call"}
        </Button>
      </>
    );
  }
  return (
    <>
      {content}
      {pending ? (
        <Link href="/(adult)/calls" asChild>
          <Button tone="secondary">Check Calls</Button>
        </Link>
      ) : null}
      <Button tone="secondary" onPress={close}>
        {pending ? "Back to chapter" : "Cancel continuation"}
      </Button>
    </>
  );
}
