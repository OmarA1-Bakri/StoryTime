import { useAuth } from "@clerk/expo";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { createChapterBoundaryRequestId } from "../../lib/chapterBoundary";
import { chapterDate } from "../../lib/chapterVault";
import {
  createProfileDeletionTransport,
  profileDeletionEnabled,
  type ProfileRemovalOptions,
  type ProfileRemovalReceipt,
} from "../../lib/profileDeletion";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { AdultReverificationProvider, useAdultReverification } from "./AdultReverification";
import { SetupCard, SetupStatus } from "./SetupControls";

type RemovalProfile = ProfileRemovalOptions["profiles"][number];
type Selection = { profile: RemovalProfile; requestId: string; uncertain: boolean };
type Activation = { cycle: number };

export function ProfileDeletion({ subject }: { subject: string }) {
  if (Platform.OS !== "ios" && Platform.OS !== "android") return null;
  const environment = process.env.EXPO_PUBLIC_APP_ENV;
  const url = process.env.EXPO_PUBLIC_CONVEX_URL;
  if (
    !url ||
    !profileDeletionEnabled(environment, url, process.env.EXPO_PUBLIC_STORYTIME_API_URL)
  ) {
    return null;
  }
  return <FocusedRemoval subject={subject} environment={environment} url={url} />;
}

function FocusedRemoval({
  subject,
  environment,
  url,
}: {
  subject: string;
  environment: string | undefined;
  url: string;
}) {
  const auth = useAuth({ treatPendingAsSignedOut: true });
  const [activation, setActivation] = useState<Activation | null>(null);
  const visible = useRef<Activation | null>(null);
  const cycle = useRef(0);
  useFocusEffect(
    useCallback(() => {
      let windowFocused = true;
      function update(active: boolean) {
        if (active === Boolean(visible.current)) return;
        visible.current = active ? { cycle: ++cycle.current } : null;
        setActivation(visible.current);
      }
      function updateFromApp() {
        update(windowFocused && AppState.currentState === "active");
      }
      updateFromApp();
      const app = AppState.addEventListener("change", (state) =>
        update(windowFocused && state === "active"),
      );
      const blur =
        Platform.OS === "android"
          ? AppState.addEventListener("blur", () => {
              windowFocused = false;
              update(false);
            })
          : null;
      const focus =
        Platform.OS === "android"
          ? AppState.addEventListener("focus", () => {
              windowFocused = true;
              updateFromApp();
            })
          : null;
      return () => {
        update(false);
        app.remove();
        blur?.remove();
        focus?.remove();
      };
    }, []),
  );
  if (!activation || !auth.isSignedIn || auth.userId !== subject || !auth.sessionId) return null;
  const usesConvexAudience = auth.sessionClaims?.aud === "convex";
  return (
    <AdultReverificationProvider
      key={JSON.stringify([subject, auth.sessionId, activation.cycle, usesConvexAudience])}
    >
      <RemovalPanel
        activation={activation}
        visible={visible}
        environment={environment}
        url={url}
        userId={subject}
        sessionId={auth.sessionId}
        usesConvexAudience={usesConvexAudience}
        getToken={auth.getToken}
      />
    </AdultReverificationProvider>
  );
}

function suffix(value: string, ids: readonly string[]) {
  let length = 6;
  while (
    length < value.length &&
    ids.some((id) => id !== value && id.endsWith(value.slice(-length)))
  ) {
    length += 1;
  }
  return value.slice(-length);
}

function sameProfile(first: RemovalProfile, next: RemovalProfile) {
  return (
    first.profileId === next.profileId &&
    first.familyId === next.familyId &&
    first.displayName === next.displayName &&
    first.role === next.role
  );
}

type View = { kind: "loading" | "unavailable" } | { kind: "ready"; options: ProfileRemovalOptions };
type Scope = Pick<RemovalProfile, "familyId" | "profileId">;

function RemovalPanel({
  activation,
  visible,
  environment,
  url,
  userId,
  sessionId,
  usesConvexAudience,
  getToken,
}: {
  activation: Activation;
  visible: { current: Activation | null };
  environment: string | undefined;
  url: string;
  userId: string;
  sessionId: string;
  usesConvexAudience: boolean;
  getToken: Parameters<typeof createProfileDeletionTransport>[0]["getToken"];
}) {
  const { runWithProof } = useAdultReverification();
  const [view, setView] = useState<View>({ kind: "loading" });
  const [selection, setSelection] = useState<Selection | null>(null);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const mounted = useRef(false);
  const credentials = useRef(getToken);
  const busy = useRef(false);
  const accepted = useRef(new Set<string>());
  const isActive = useCallback(
    () => mounted.current && visible.current === activation && AppState.currentState === "active",
    [activation, visible],
  );
  useLayoutEffect(() => {
    credentials.current = getToken;
  }, [getToken]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const transport = useMemo(
    () =>
      createProfileDeletionTransport({
        environment,
        convexUrl: url,
        context: { userId, sessionId },
        isActive,
        getToken: (options) => credentials.current(options),
        usesConvexAudience,
      }),
    [environment, url, userId, sessionId, isActive, usesConvexAudience],
  );

  const readOptions = useCallback(
    async (hide?: string) => {
      let options: ProfileRemovalOptions | null = null;
      try {
        const response = await transport.options();
        if (response) {
          options = {
            ...response,
            profiles: response.profiles.filter(
              ({ profileId }) => profileId !== hide && !accepted.current.has(profileId),
            ),
          };
        }
      } catch {
        // Reads that fail schema or session checks grant no UI access.
      }
      if (isActive()) setView(options ? { kind: "ready", options } : { kind: "unavailable" });
      return options;
    },
    [isActive, transport],
  );

  useEffect(() => {
    void readOptions();
  }, [readOptions]);

  async function refresh() {
    if (!isActive() || busy.current) return;
    setSelection(null);
    setMessage("");
    setView({ kind: "loading" });
    busy.current = true;
    try {
      await readOptions();
    } finally {
      busy.current = false;
    }
  }

  async function acknowledge(profile: Scope, receipt: ProfileRemovalReceipt) {
    const { profileId, familyId } = profile;
    accepted.current.add(profileId);
    setSelection(null);
    setView((current) =>
      current.kind === "ready"
        ? {
            kind: "ready",
            options: {
              profiles: current.options.profiles.filter((row) => row.profileId !== profileId),
              receipts: [
                ...current.options.receipts.filter((row) => row.profileId !== profileId),
                { ...receipt, profileId, familyId },
              ],
            },
          }
        : current,
    );
    await readOptions();
  }

  async function submit() {
    if (!selection || selection.uncertain || busy.current || !isActive()) return;
    const { profile, requestId } = selection;
    busy.current = true;
    setPending(true);
    setMessage("");
    try {
      const result = await transport.submit(
        { profileId: profile.profileId, requestId },
        runWithProof,
      );
      if (!isActive()) return;
      switch (result.kind) {
        case "accepted":
          await acknowledge(profile, result.receipt);
          break;
        case "cancelled":
          setSelection(null);
          break;
        case "verification":
          setMessage("StoryTime couldn’t verify your adult account. Try verifying again.");
          break;
        case "denied":
        case "unavailable":
          setSelection(null);
          setView({ kind: "loading" });
          setMessage(
            result.kind === "denied"
              ? "StoryTime couldn’t authorize profile removal for this adult."
              : "StoryTime couldn’t request profile removal. Check the available profiles and try again.",
          );
          await readOptions(result.kind === "denied" ? profile.profileId : undefined);
          break;
        case "unconfirmed":
          setSelection({ profile, requestId, uncertain: true });
          setMessage(
            "StoryTime couldn’t confirm the request. Check its status before trying again.",
          );
          break;
      }
    } finally {
      busy.current = false;
      if (isActive()) setPending(false);
    }
  }

  async function checkStatus() {
    if (!selection?.uncertain || busy.current || !isActive()) return;
    const { profile, requestId } = selection;
    busy.current = true;
    setPending(true);
    setMessage("");
    try {
      const receipt = await transport.status(profile.profileId);
      if (!isActive()) return;
      if (receipt) {
        await acknowledge(profile, receipt);
        return;
      }
      const options = await readOptions();
      if (!isActive()) return;
      const stillAvailable = options?.profiles.find((row) => sameProfile(profile, row));
      setSelection(
        stillAvailable ? { profile: stillAvailable, requestId, uncertain: false } : null,
      );
      setMessage(
        stillAvailable
          ? "No removal receipt is available. You can verify again to retry the same request."
          : "This removal request is unavailable to check for this adult.",
      );
    } catch {
      if (isActive()) setMessage("StoryTime couldn’t check the removal status. Try again.");
    } finally {
      busy.current = false;
      if (isActive()) setPending(false);
    }
  }

  const available = view.kind === "ready" ? view.options : null;
  const rows = available ? [...available.profiles, ...available.receipts] : [];
  function scopeLabel(scope: Scope) {
    return `Family ${suffix(
      scope.familyId,
      rows.map(({ familyId }) => familyId),
    )} · Profile ${suffix(
      scope.profileId,
      rows.map(({ profileId }) => profileId),
    )}`;
  }
  function targetLabel(profile: RemovalProfile) {
    return `${profile.displayName} · ${profile.role === "owner" ? "Owner" : "Guardian"} · ${scopeLabel(profile)}`;
  }

  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Child profile removal
      </Text>
      {message ? <SetupStatus>{message}</SetupStatus> : null}
      {view.kind === "loading" ? <SetupStatus>Checking removal options…</SetupStatus> : null}
      {view.kind === "unavailable" ? (
        <SetupStatus>Removal options are unavailable for this adult.</SetupStatus>
      ) : null}
      {available && !selection ? (
        <>
          {available.profiles.length === 0 ? (
            <Text>No child profiles are available to remove.</Text>
          ) : null}
          {available.profiles.map((profile) => (
            <Button
              key={profile.profileId}
              tone="danger"
              disabled={pending}
              onPress={() => {
                if (busy.current || !isActive()) return;
                setMessage("");
                setSelection({
                  profile,
                  requestId: createChapterBoundaryRequestId(),
                  uncertain: false,
                });
              }}
            >
              {`Remove ${targetLabel(profile)}`}
            </Button>
          ))}
        </>
      ) : null}
      {selection ? (
        <>
          <Text variant="label" accessibilityRole="header">
            {selection.uncertain ? scopeLabel(selection.profile) : targetLabel(selection.profile)}
          </Text>
          {selection.uncertain ? (
            <Button
              loading={pending}
              loadingLabel="Checking removal status…"
              onPress={() => void checkStatus()}
            >
              Check removal status
            </Button>
          ) : (
            <>
              <Text>
                Removing this profile ends its active calls and blocks access to its chapters and
                replays while removal is processed.
              </Text>
              <Text>
                Removal applies to this child profile and its data. A minimal audit record of the
                request is kept.
              </Text>
              {pending ? (
                <SetupStatus>Verifying your account and requesting removal…</SetupStatus>
              ) : null}
              <Button tone="danger" disabled={pending} onPress={() => void submit()}>
                Verify and request removal
              </Button>
              <Button
                tone="secondary"
                disabled={pending}
                onPress={() => {
                  if (busy.current) return;
                  setSelection(null);
                  setMessage("");
                }}
              >
                Cancel removal
              </Button>
            </>
          )}
        </>
      ) : null}
      {available?.receipts.map((row) => (
        <SetupCard key={row.profileId}>
          <Text variant="label" accessibilityRole="header">
            {scopeLabel(row)}
          </Text>
          <SetupStatus>
            {row.status === "partial"
              ? "Access blocked. Some data still needs to be removed."
              : "Access blocked. Removal is in progress."}
          </SetupStatus>
          <Text>Updated {chapterDate(row.updatedAt)}</Text>
        </SetupCard>
      ))}
      {view.kind !== "loading" && !selection ? (
        <Button tone="secondary" disabled={pending} onPress={() => void refresh()}>
          Refresh removal options
        </Button>
      ) : null}
    </SetupCard>
  );
}
