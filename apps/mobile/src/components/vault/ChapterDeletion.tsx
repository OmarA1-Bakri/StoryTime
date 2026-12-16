import type { ChapterDeletionStatus } from "@storytime/validators/src/chapterDeletion";
import type { ConvexReactClient } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { useFocusEffect } from "expo-router";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import {
  createChapterDeletionAttempt,
  type ChapterDeletionFailure,
  type ChapterDeletionPayload,
} from "../../lib/chapterDeletion";
import { useAdultReverification } from "../profile/AdultReverification";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { VaultDenied, VaultLoading } from "./VaultRoute";

const requestChapterDeletion = makeFunctionReference<
  "mutation",
  ChapterDeletionPayload & { recentAuthProof: string },
  unknown
>("chapterDeletion:requestChapterDeletion");

type RemovalState =
  | { kind: "idle" | "confirming" | "submitting" }
  | { kind: "failure"; failure: ChapterDeletionFailure; uncertain: boolean }
  | { kind: "accepted"; receipt: ChapterDeletionStatus };

export function useChapterRemoval(
  client: ConvexReactClient,
  chapterId: string,
  canRequest: boolean,
) {
  const { runWithProof } = useAdultReverification();
  const [state, setState] = useState<RemovalState>({ kind: "idle" });
  const attempt = useRef<{ requestId: string; uncertain: boolean } | null>(null);
  const active = useRef<object | null>(null);
  const busy = useRef(false);
  const eligible = useRef(false);
  useLayoutEffect(() => {
    eligible.current = canRequest;
    return () => {
      eligible.current = false;
    };
  }, [canRequest]);
  useFocusEffect(
    useCallback(() => {
      active.current = {};
      function invalidate() {
        // VaultRoute keys this subtree by session and visibility version. Returning to the
        // foreground remounts it and checks the server for any committed removal.
        active.current = null;
      }
      const foreground = AppState.addEventListener("change", (next) => {
        if (next !== "active") invalidate();
      });
      const blur = Platform.OS === "android" ? AppState.addEventListener("blur", invalidate) : null;
      return () => {
        invalidate();
        foreground.remove();
        blur?.remove();
      };
    }, []),
  );

  async function submit() {
    const session = active.current;
    const isActive = () =>
      session !== null && active.current === session && AppState.currentState === "active";
    if (
      !isActive() ||
      !eligible.current ||
      busy.current ||
      (state.kind !== "confirming" && state.kind !== "failure")
    )
      return;
    busy.current = true;
    const ticket = attempt.current ?? {
      requestId: `remove_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`,
      uncertain: false,
    };
    attempt.current = ticket;
    setState({ kind: "submitting" });
    let accepted = false;
    try {
      const run = createChapterDeletionAttempt({
        payload: { chapterId, requestId: ticket.requestId },
        verify: runWithProof,
        mutate: (args) => client.mutation(requestChapterDeletion, args),
        isActive: () => isActive() && eligible.current,
      });
      const result = await run();
      if (!result || !isActive()) return;
      if (result.kind === "accepted") {
        accepted = true;
        setState({ kind: "accepted", receipt: result.status });
      } else if (result.kind === "cancelled" && !ticket.uncertain) {
        attempt.current = null;
        setState({ kind: "idle" });
      } else {
        ticket.uncertain ||= result.kind === "unconfirmed";
        setState({ kind: "failure", failure: result, uncertain: ticket.uncertain });
      }
    } finally {
      if (!accepted) busy.current = false;
    }
  }

  return {
    state,
    confirm: () => setState({ kind: "confirming" }),
    submit,
    cancel: () => {
      if (busy.current || attempt.current?.uncertain) return;
      attempt.current = null;
      setState({ kind: "idle" });
    },
  };
}

export function ChapterRemovalControls({
  removal,
  refresh,
}: {
  removal: ReturnType<typeof useChapterRemoval>;
  refresh: () => void;
}) {
  const { state, confirm, submit, cancel } = removal;
  switch (state.kind) {
    case "idle":
      return (
        <Button tone="danger" onPress={confirm}>
          Remove chapter
        </Button>
      );
    case "confirming":
      return (
        <>
          <Text variant="label" accessibilityRole="header">
            Remove this chapter?
          </Text>
          <Text>
            Removing this chapter stops replay access for everyone in the family. The chapter and
            its recordings will be permanently removed.
          </Text>
          <Button tone="danger" onPress={() => void submit()}>
            Verify and remove chapter
          </Button>
          <Button tone="secondary" onPress={cancel}>
            Keep chapter
          </Button>
        </>
      );
    case "submitting":
      return <VaultLoading>Verifying your account and requesting removal…</VaultLoading>;
    case "accepted":
      return null;
    case "failure": {
      if (state.failure.kind === "denied") return <VaultDenied retry={refresh} />;
      const message =
        state.failure.kind === "verification"
          ? state.failure.message
          : state.uncertain
            ? "The removal request couldn’t be confirmed. Try again to check or finish requesting removal."
            : "The removal request couldn’t be sent. Please try again.";
      return (
        <>
          <Text accessibilityRole="alert">{message}</Text>
          <Button tone="danger" onPress={() => void submit()}>
            Retry removal request
          </Button>
          {state.uncertain ? null : (
            <Button tone="secondary" onPress={cancel}>
              Back to chapter
            </Button>
          )}
        </>
      );
    }
  }
}
