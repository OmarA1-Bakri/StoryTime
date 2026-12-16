import { useConvex, useMutation, useQuery } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useFocusEffect } from "expo-router";
import { AppState, Platform, Share } from "react-native";
import { createChapterBoundaryRequestId } from "../../lib/chapterBoundary";
import {
  forgetPrivacyExport,
  pendingPrivacyExport,
  readPrivacyExportStatus,
  rememberPrivacyExport,
  retrievePrivacyExport,
  submitPrivacyExport,
  type PrivacyExportPreview,
  type PrivacyExportRequest,
  type PrivacyExportStatus,
  type PrivacyExportTarget,
} from "../../lib/privacyExport";
import type { FamilyId } from "../../lib/profileSetup";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { useAdultReverification } from "./AdultReverification";
import { SetupStatus } from "./SetupControls";

const latestExport = makeFunctionReference<"query", { familyId: FamilyId }, unknown>(
  "privacyExport:latest",
);
const exportStatus = makeFunctionReference<"query", PrivacyExportTarget, unknown>(
  "privacyExport:status",
);
const requestExport = makeFunctionReference<"mutation", PrivacyExportRequest, unknown>(
  "privacyExport:request",
);
const downloadExport = makeFunctionReference<"mutation", PrivacyExportRequest, unknown>(
  "privacyExportDelivery:download",
);

type Submission =
  | { kind: "idle" | "sending" | "accepted" | "denied" | "unavailable" }
  | { kind: "retry"; message: string };

type Delivery =
  | { kind: "idle" | "verifying" }
  | { kind: "retry" | "blocked"; message: string }
  | { kind: "preview"; preview: PrivacyExportPreview; share: "idle" | "opening" | "failed" };

const deliveryFailure = {
  denied: "StoryTime couldn’t verify access to this export.",
  unavailable: "This export is unavailable. It may have expired.",
  expired: "Your export expired. Check its status before requesting a new one.",
  rate_limited: "You’ve reached the access limit for this export.",
  invalid: "StoryTime couldn’t identify this export.",
};

function exportStatusMessage(status: PrivacyExportStatus["status"]) {
  switch (status) {
    case "queued":
      return "Your export request is queued.";
    case "processing":
      return "StoryTime is preparing your export.";
    case "ready":
      return "Your test export is ready.";
    case "failed":
      return "StoryTime couldn’t prepare your export. You can request a new one.";
    case "expired":
      return "Your export expired. You can request a new one.";
  }
}

export function PrivacyExport({ familyId, session }: { familyId: FamilyId; session: string }) {
  const client = useConvex();
  const request = useMutation(requestExport);
  const { runWithProof } = useAdultReverification();
  const [pendingId, setPendingId] = useState(() => pendingPrivacyExport(client, session, familyId));
  const latest = readPrivacyExportStatus(useQuery(latestExport, { familyId }));
  const exact = readPrivacyExportStatus(
    useQuery(exportStatus, pendingId ? { familyId, requestId: pendingId } : "skip"),
  );
  const [confirming, setConfirming] = useState(false);
  const [submission, setSubmission] = useState<Submission>({ kind: "idle" });
  const active = useRef<object | null>(null);
  const busy = useRef(false);
  const observedId = useRef<string | undefined>(undefined);
  useFocusEffect(
    useCallback(() => {
      const focus = {};
      active.current = focus;
      return () => {
        active.current = null;
        busy.current = false;
        setConfirming(false);
        setSubmission({ kind: "idle" });
      };
    }, []),
  );

  const observed =
    pendingId && (latest?.requestId === pendingId || exact?.requestId === pendingId)
      ? pendingId
      : undefined;
  useLayoutEffect(() => {
    if (!observed) return;
    observedId.current = observed;
    forgetPrivacyExport(client, session, { familyId, requestId: observed });
    setPendingId(undefined);
    setSubmission((current) => (current.kind === "sending" ? current : { kind: "idle" }));
  }, [client, familyId, observed, session]);

  const mayRequest = latest === null || latest?.status === "failed" || latest?.status === "expired";
  const delivery = useExportDelivery(
    familyId,
    session,
    latest?.status === "ready" ? latest.requestId : undefined,
  );

  async function submit() {
    const focus = active.current;
    const isActive = () =>
      focus !== null && active.current === focus && AppState.currentState === "active";
    if (!isActive() || busy.current || !mayRequest || (pendingId ? exact !== null : !confirming))
      return;
    busy.current = true;
    setConfirming(false);
    setSubmission({ kind: "sending" });
    const target = { familyId, requestId: pendingId ?? createChapterBoundaryRequestId() };
    try {
      const result = await submitPrivacyExport({
        target,
        verify: runWithProof,
        isActive,
        send: (args) => {
          rememberPrivacyExport(client, session, target);
          setPendingId(target.requestId);
          return request(args);
        },
      });
      if (result && isActive()) {
        setSubmission(
          observedId.current === target.requestId || result.kind === "cancelled"
            ? { kind: "idle" }
            : result,
        );
      }
    } finally {
      if (active.current === focus) busy.current = false;
    }
  }

  if (submission.kind === "denied")
    return (
      <SetupStatus>
        StoryTime couldn’t verify access to privacy exports for this family.
      </SetupStatus>
    );
  if (submission.kind === "unavailable")
    return <SetupStatus>Privacy exports are unavailable right now.</SetupStatus>;
  if (latest === undefined) return <SetupStatus>Checking for a privacy export…</SetupStatus>;

  return (
    <>
      {latest ? (
        <SetupStatus>{exportStatusMessage(latest.status)}</SetupStatus>
      ) : pendingId ? null : (
        <SetupStatus>No privacy export has been requested.</SetupStatus>
      )}
      {submission.kind === "sending" ? (
        <SetupStatus>Verifying your adult account and requesting an export…</SetupStatus>
      ) : submission.kind === "accepted" ? (
        <SetupStatus>Checking the export request status…</SetupStatus>
      ) : pendingId && exact === undefined ? (
        <SetupStatus>Checking your previous export request…</SetupStatus>
      ) : latest?.status === "ready" ? (
        delivery
      ) : (
        mayRequest && (
          <>
            {submission.kind === "retry" ? (
              <Text accessibilityRole="alert">{submission.message}</Text>
            ) : null}
            {pendingId ? (
              <Button onPress={submit}>Verify and retry export request</Button>
            ) : confirming ? (
              <>
                <Text>Request a free export of the test data available to your adult account?</Text>
                <Button onPress={submit}>Verify and request export</Button>
                <Button tone="secondary" onPress={() => setConfirming(false)}>
                  Cancel export request
                </Button>
              </>
            ) : (
              <Button onPress={() => setConfirming(true)}>Request a free privacy export</Button>
            )}
          </>
        )
      )}
    </>
  );
}

function useExportDelivery(familyId: FamilyId, session: string, requestId: string | undefined) {
  const client = useConvex();
  const download = useMutation(downloadExport);
  const { runWithProof } = useAdultReverification();
  const [state, setState] = useState<Delivery>({ kind: "idle" });
  const current = useRef<Delivery>(state);
  const scope = useRef<{
    client: object;
    familyId: FamilyId;
    session: string;
    requestId: string;
  } | null>(null);
  const foreground = useRef<object | null>(null);
  const update = useCallback((next: Delivery) => {
    current.current = next;
    setState(next);
  }, []);

  useLayoutEffect(() => {
    scope.current = requestId ? { client, familyId, session, requestId } : null;
    update({ kind: "idle" });
    return () => {
      scope.current = null;
      current.current = { kind: "idle" };
    };
  }, [client, familyId, requestId, session, update]);

  useFocusEffect(
    useCallback(() => {
      function activate() {
        if (AppState.currentState === "active") foreground.current ??= {};
      }
      function deactivate() {
        foreground.current = null;
        if (current.current.kind !== "blocked") update({ kind: "idle" });
      }
      activate();
      const change = AppState.addEventListener("change", (next) =>
        next === "active" ? activate() : deactivate(),
      );
      const blur = Platform.OS === "android" ? AppState.addEventListener("blur", deactivate) : null;
      const focus = Platform.OS === "android" ? AppState.addEventListener("focus", activate) : null;
      return () => {
        deactivate();
        change.remove();
        blur?.remove();
        focus?.remove();
      };
    }, [update]),
  );

  const preview = state.kind === "preview" ? state.preview : null;
  useLayoutEffect(() => {
    if (!preview) return;
    const expire = () => {
      if (current.current.kind === "preview" && current.current.preview === preview)
        update({ kind: "blocked", message: deliveryFailure.expired });
    };
    const timer = setTimeout(expire, Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, update]);

  function activeScope() {
    const target = scope.current;
    const visibility = foreground.current;
    if (
      !target ||
      !visibility ||
      target.client !== client ||
      target.familyId !== familyId ||
      target.session !== session ||
      target.requestId !== requestId ||
      AppState.currentState !== "active"
    )
      return null;
    return {
      target: { familyId, requestId: target.requestId },
      isActive: () =>
        scope.current === target &&
        foreground.current === visibility &&
        AppState.currentState === "active",
    };
  }

  async function retrieve() {
    const access = activeScope();
    if (!access || (current.current.kind !== "idle" && current.current.kind !== "retry")) return;
    update({ kind: "verifying" });
    const result = await retrievePrivacyExport({ ...access, verify: runWithProof, send: download });
    if (!result || !access.isActive()) return;
    switch (result.kind) {
      case "preview":
        update({ ...result, share: "idle" });
        break;
      case "retry":
        update(result);
        break;
      case "cancelled":
        update({ kind: "idle" });
        break;
      default:
        update({ kind: "blocked", message: deliveryFailure[result.kind] });
    }
  }

  async function share() {
    const access = activeScope();
    const shown = current.current;
    if (
      !access ||
      shown.kind !== "preview" ||
      shown.preview !== preview ||
      shown.share === "opening"
    )
      return;
    if (Date.now() >= shown.preview.expiresAt) {
      update({ kind: "blocked", message: deliveryFailure.expired });
      return;
    }
    const opening = { ...shown, share: "opening" as const };
    update(opening);
    try {
      await Share.share({ message: shown.preview.json });
      if (access.isActive() && current.current === opening) update({ ...shown, share: "idle" });
    } catch {
      if (access.isActive() && current.current === opening) update({ ...shown, share: "failed" });
    }
  }

  if (state.kind === "verifying")
    return <SetupStatus>Verifying your adult account and opening your export…</SetupStatus>;
  if (state.kind === "blocked") return <Text accessibilityRole="alert">{state.message}</Text>;
  if (state.kind === "preview") {
    return (
      <>
        <Text accessibilityRole="header">Privacy export JSON</Text>
        <Text>{state.preview.json}</Text>
        <Text>Sharing sends this JSON text outside StoryTime to the app or action you choose.</Text>
        {state.share === "failed" ? (
          <Text accessibilityRole="alert">StoryTime couldn’t open system sharing. Try again.</Text>
        ) : null}
        <Button onPress={share} loading={state.share === "opening"} loadingLabel="Opening sharing…">
          Share export JSON
        </Button>
        <Button
          tone="secondary"
          onPress={() => {
            if (current.current.kind === "preview" && current.current.preview === preview)
              update({ kind: "idle" });
          }}
        >
          Close export preview
        </Button>
      </>
    );
  }
  return (
    <>
      {state.kind === "retry" ? <Text accessibilityRole="alert">{state.message}</Text> : null}
      <Button onPress={retrieve}>
        {state.kind === "retry" ? "Verify and retry opening export" : "Verify and view export"}
      </Button>
    </>
  );
}
