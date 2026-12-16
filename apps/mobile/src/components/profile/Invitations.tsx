import { useAuth } from "@clerk/expo";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  AppState,
  findNodeHandle,
  Platform,
  type View as NativeView,
} from "react-native";
import { AdultReverificationError } from "../../lib/adultReverification";
import { useChildModeHandoffPending } from "../../lib/AuthRouter";
import { createChapterBoundaryRequestId } from "../../lib/chapterBoundary";
import {
  createInvitationTransport,
  invitationFailure,
  normalizeInvitationAdultId,
  normalizeInvitationCode,
  removeMemberAction,
  type InvitationCommand,
  type InvitationProfileView,
  type InvitationReceipt,
  type InvitationResult,
  type MemberRemovalCommand,
  type MemberRemovalReceipt,
} from "../../lib/invitations";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { AdultReverificationProvider, useAdultReverification } from "./AdultReverification";
import { SetupCard, SetupField, SetupQueryBoundary, SetupStatus } from "./SetupControls";

type Transport = ReturnType<typeof createInvitationTransport>;
type Scope = { transport: Transport; isActive: () => boolean };
type ProfileScope = { familyId: string; profileId: string };
type View<T> =
  | { kind: "loading" }
  | { kind: "failed"; message: string; denied: boolean }
  | { kind: "ready"; value: T };

const failureMessages = {
  cancelled: "Verification was cancelled. You can try again.",
  verification: "StoryTime couldn’t verify your adult account. Try verifying again.",
  invalid: "This invitation code is invalid. Check the code and try again.",
  expired: "This invitation has expired. Ask the inviter for a new code.",
  changed: "This invitation changed or has already been used. Check the current status.",
  denied: "StoryTime couldn’t authorize this invitation action.",
  unavailable: "StoryTime couldn’t confirm the result. Check your access or try again.",
};

function useInvitationView<T>(read: () => Promise<T>, isActive: () => boolean) {
  const [view, setView] = useState<View<T>>({ kind: "loading" });
  const latest = useRef(0);
  const reload = useCallback(async () => {
    if (!isActive()) return;
    const attempt = ++latest.current;
    setView({ kind: "loading" });
    try {
      const value = await read();
      if (isActive() && latest.current === attempt) setView({ kind: "ready", value });
    } catch (error) {
      if (isActive() && latest.current === attempt) {
        const denied = invitationFailure(error) === "denied";
        setView({
          kind: "failed",
          denied,
          message: denied
            ? "Invitation access is unavailable to this adult."
            : "StoryTime couldn’t load invitations.",
        });
      }
    }
  }, [isActive, read]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { view, reload };
}

/** Blur, background, handoff and a new Clerk session all discard the scoped invitation UI. */
export function Invitations(props: { profile?: ProfileScope }) {
  const [active, setActive] = useState(false);
  const [activation, setActivation] = useState(0);
  const focused = useRef(false);
  const handoffPending = useChildModeHandoffPending();
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      setActive(AppState.currentState === "active");
      const subscription = AppState.addEventListener("change", (state) => {
        if (state !== "active") setActivation((previous) => previous + 1);
        setActive(state === "active");
      });
      return () => {
        focused.current = false;
        subscription.remove();
        setActivation((previous) => previous + 1);
        setActive(false);
      };
    }, []),
  );
  const auth = useAuth({ treatPendingAsSignedOut: true });
  if (handoffPending || !active || !auth.isSignedIn || !auth.userId || !auth.sessionId) return null;
  return (
    <SetupQueryBoundary
      key={JSON.stringify([
        auth.userId,
        auth.sessionId,
        activation,
        props.profile?.familyId,
        props.profile?.profileId,
      ])}
      message="StoryTime couldn’t open this invitation panel."
    >
      <InvitationSession
        {...props}
        userId={auth.userId}
        sessionId={auth.sessionId}
        usesConvexAudience={auth.sessionClaims?.aud === "convex"}
        getToken={auth.getToken}
        focused={focused}
      />
    </SetupQueryBoundary>
  );
}

function InvitationSession({
  profile,
  userId,
  sessionId,
  getToken,
  usesConvexAudience,
  focused,
}: {
  profile?: ProfileScope;
  userId: string;
  sessionId: string;
  getToken: Parameters<typeof createInvitationTransport>[0]["getToken"];
  usesConvexAudience: boolean;
  focused: { current: boolean };
}) {
  const mounted = useRef(false);
  const credentials = useRef(getToken);
  useLayoutEffect(() => {
    credentials.current = getToken;
  }, [getToken]);
  const isActive = useCallback(
    () => mounted.current && focused.current && AppState.currentState === "active",
    [focused],
  );
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const scope = useMemo(
    () => ({
      isActive,
      transport: createInvitationTransport({
        convexUrl: process.env.EXPO_PUBLIC_CONVEX_URL ?? "",
        context: { userId, sessionId },
        isActive,
        getToken: (options) => credentials.current(options),
        usesConvexAudience,
      }),
    }),
    [isActive, sessionId, userId, usesConvexAudience],
  );

  return profile ? (
    <AdultReverificationProvider>
      <ProfileInvitations {...scope} {...profile} />
    </AdultReverificationProvider>
  ) : (
    <>
      <InvitationRedemption {...scope} />
      <DelegatedInvitations {...scope} />
    </>
  );
}

function DelegatedInvitations({ transport, isActive }: Scope) {
  const { view, reload } = useInvitationView(transport.delegated, isActive);
  const [selected, setSelected] = useState<string>();
  const target =
    view.kind === "ready"
      ? view.value.profiles.find(({ profileId }) => profileId === selected)
      : undefined;

  function refresh() {
    setSelected(undefined);
    void reload();
  }

  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Profiles you help manage
      </Text>
      {view.kind === "loading" && <SetupStatus>Checking delegated profile access…</SetupStatus>}
      {view.kind === "failed" && <SetupStatus>{view.message}</SetupStatus>}
      {view.kind !== "loading" && (
        <Button tone="secondary" onPress={refresh}>
          Refresh delegated profiles
        </Button>
      )}
      {view.kind === "ready" && (
        <>
          {view.value.profiles.length === 0 && <Text>No delegated profiles.</Text>}
          {view.value.profiles.map((item) => (
            <Button
              key={item.profileId}
              tone="secondary"
              onPress={() => setSelected(item.profileId)}
            >
              Manage invitations for {item.displayName}
            </Button>
          ))}
          {view.value.truncated && (
            <SetupStatus>Only the most recent delegated profiles are shown.</SetupStatus>
          )}
        </>
      )}
      {target && (
        <>
          <Invitations profile={target} />
          <Button tone="secondary" onPress={() => setSelected(undefined)}>
            Close delegated profile
          </Button>
        </>
      )}
    </SetupCard>
  );
}

function InvitationRedemption({ transport, isActive }: Scope) {
  const { view, reload } = useInvitationView(transport.self, isActive);
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<string>();
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);

  async function redeem(decision: "accept" | "decline") {
    if (!isActive() || busy.current || view.kind !== "ready") return;
    const token = normalizeInvitationCode(value);
    if (!token) {
      setStatus(failureMessages.invalid);
      return;
    }
    busy.current = true;
    setSaving(true);
    setStatus(undefined);
    try {
      const response = await transport.redeem(decision, token);
      if (!isActive()) return;
      setValue("");
      setStatus(
        response.status === "accepted"
          ? "Invitation accepted. Your approved adult access was saved."
          : "Invitation declined.",
      );
    } catch (error) {
      if (isActive()) {
        const failure = invitationFailure(error);
        if (failure !== "unavailable") setValue("");
        setStatus(failureMessages[failure]);
      }
    } finally {
      busy.current = false;
      if (isActive()) setSaving(false);
    }
  }

  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Private family invitations
      </Text>
      {view.kind === "loading" && <SetupStatus>Checking your adult invitation access…</SetupStatus>}
      {view.kind === "failed" && (
        <>
          <SetupStatus>{view.message}</SetupStatus>
          <Button tone="secondary" onPress={() => void reload()}>
            Retry invitation access
          </Button>
        </>
      )}
      {view.kind === "ready" && (
        <>
          <Text>Share your adult ID privately with the family adult inviting you.</Text>
          <Text selectable accessibilityLabel={`Your adult ID: ${view.value.userId}`}>
            {view.value.userId}
          </Text>
          <Text>
            Enter the private code you received to accept or decline approved adult access to the
            invited profile.
          </Text>
          <SetupField
            accessibilityLabel="Private invitation code"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect={false}
            textContentType="none"
            spellCheck={false}
            secureTextEntry
            editable={!saving}
            maxLength={128}
            value={value}
            onChangeText={(next) => {
              setValue(next);
              setStatus(undefined);
            }}
          />
          <Button disabled={!value.trim() || saving} onPress={() => void redeem("accept")}>
            Accept invitation
          </Button>
          <Button
            tone="secondary"
            disabled={!value.trim() || saving}
            onPress={() => void redeem("decline")}
          >
            Decline invitation
          </Button>
          {saving && <SetupStatus>Checking the private code…</SetupStatus>}
          {status && <SetupStatus>{status}</SetupStatus>}
        </>
      )}
    </SetupCard>
  );
}

type ManagementCommand = InvitationCommand | MemberRemovalCommand;
type PrivateCode = { kind: "code"; invitationId: string; token: string; expiresAt: number };
type ManagementState =
  | { kind: "idle" }
  | { kind: "working"; removal: boolean }
  | { kind: "confirmRemoval"; command: MemberRemovalCommand; privateCode?: PrivateCode }
  | { kind: "notice"; message: string }
  | { kind: "check" | "retry"; command: ManagementCommand; message?: string }
  | PrivateCode;

function focusRemovalControl(control: NativeView | null) {
  if (!control) return;
  if (Platform.OS === "web") control.focus();
  else {
    const handle = findNodeHandle(control);
    if (handle !== null) AccessibilityInfo.setAccessibilityFocus(handle);
  }
}

function displayDate(value: number) {
  return new Date(value).toLocaleString();
}

function ProfileInvitations({ transport, isActive, familyId, profileId }: Scope & ProfileScope) {
  const read = useCallback(() => transport.profile(profileId), [transport, profileId]);
  const { view, reload } = useInvitationView(read, isActive);
  const { runWithProof } = useAdultReverification();
  const busy = useRef(false);
  const [adult, setAdult] = useState("");
  const [state, setState] = useState<ManagementState>({ kind: "idle" });
  const cancelRemoval = useRef<NativeView>(null);
  const removalTrigger = useRef<NativeView>(null);
  const [restoreRemovalFocus, setRestoreRemovalFocus] = useState<string>();
  const ownershipLost =
    (view.kind === "ready" && view.value.role !== "owner") ||
    (view.kind === "failed" && view.denied);

  function matchesCurrentAssignment({ payload }: MemberRemovalCommand) {
    return (
      view.kind === "ready" &&
      view.value.role === "owner" &&
      payload.profileId === profileId &&
      view.value.adults.some(
        (row) =>
          row.userId === payload.memberUserId &&
          row.assignmentId === payload.assignmentId &&
          row.updatedAt === payload.expectedUpdatedAt,
      )
    );
  }

  useLayoutEffect(() => {
    if (state.kind === "confirmRemoval") focusRemovalControl(cancelRemoval.current);
    if (restoreRemovalFocus && state.kind !== "confirmRemoval") {
      focusRemovalControl(removalTrigger.current);
      setRestoreRemovalFocus(undefined);
    }
  }, [state.kind, restoreRemovalFocus]);

  useEffect(() => {
    if (ownershipLost && "command" in state && state.command.action === removeMemberAction) {
      setState({ kind: "notice", message: "StoryTime couldn’t authorize this access removal." });
    }
  }, [ownershipLost, state]);

  useEffect(() => {
    if (state.kind !== "code") return;
    if (
      view.kind === "failed" ||
      (view.kind === "ready" &&
        !view.value.pending.some(({ invitationId }) => invitationId === state.invitationId))
    ) {
      setState({
        kind: "notice",
        message:
          "The private code is unavailable. Refresh the invitation status to check whether you can replace it.",
      });
      return;
    }
    const remaining = state.expiresAt - Date.now();
    const expiry = setTimeout(
      () => setState({ kind: "notice", message: "The private code has expired." }),
      Math.max(0, Math.min(remaining, 2_147_483_647)),
    );
    return () => clearTimeout(expiry);
  }, [state, view]);

  async function showReceipt(
    response: InvitationReceipt | InvitationResult | MemberRemovalReceipt,
  ) {
    if (!("action" in response)) {
      setState({
        kind: "notice",
        message:
          "Approved adult access was removed for this profile. Any affected call shutdown was scheduled.",
      });
      await reload();
      return;
    }
    setAdult("");
    if (response.status === "revoked") {
      setState({ kind: "notice", message: "Pending invitation revoked." });
    } else if ("token" in response && response.token) {
      setState({
        kind: "code",
        invitationId: response.invitationId,
        token: response.token,
        expiresAt: response.expiresAt,
      });
    } else {
      setState({
        kind: "notice",
        message:
          "Invitation saved. Its private code was available only once. Use Replace code on the pending invitation to make a new one.",
      });
    }
    await reload();
  }

  async function recover(command: ManagementCommand) {
    const removal = command.action === removeMemberAction;
    try {
      const response = removal
        ? await transport.removalStatus(familyId, command)
        : await transport.status(familyId, command);
      if (!isActive()) return;
      if (response) await showReceipt(response);
      else {
        setState({ kind: "retry", command });
        if (removal) await reload();
      }
    } catch (error) {
      if (isActive()) {
        if (invitationFailure(error) === "denied") {
          setState({
            kind: "notice",
            message: removal
              ? "StoryTime couldn’t authorize this access removal."
              : failureMessages.denied,
          });
          await reload();
        } else {
          setState({ kind: "check", command });
        }
      }
    }
  }

  async function manage(command: ManagementCommand, retrying = false) {
    if (!isActive() || busy.current || view.kind !== "ready") return;
    const removal = command.action === removeMemberAction;
    if (removal && !matchesCurrentAssignment(command)) return;
    busy.current = true;
    setState({ kind: "working", removal });
    let dispatched = false;
    try {
      const response = await runWithProof<InvitationResult | MemberRemovalReceipt>(
        command,
        (proof) => {
          if (!isActive()) throw new AdultReverificationError("cancelled");
          const markDispatched = () => {
            dispatched = true;
          };
          return removal
            ? transport.removeMember(command, proof, markDispatched)
            : transport.manage(command, proof, markDispatched);
        },
      );
      if (isActive()) await showReceipt(response);
    } catch (error) {
      if (!isActive()) return;
      const failure = invitationFailure(error);
      const message =
        removal && failure === "changed"
          ? "This approved adult assignment changed. Review the current access before trying again."
          : removal && failure === "denied"
            ? "StoryTime couldn’t authorize this access removal."
            : failureMessages[failure];
      if (dispatched && (failure === "unavailable" || (removal && failure === "cancelled"))) {
        await recover(command);
      } else if (retrying && !dispatched) {
        setState({ kind: "retry", command, message });
      } else {
        setState({ kind: "notice", message });
        if (failure === "changed" || failure === "expired" || failure === "denied") await reload();
      }
    } finally {
      busy.current = false;
    }
  }

  async function checkAgain(command: ManagementCommand) {
    if (!isActive() || busy.current || (command.action === removeMemberAction && ownershipLost))
      return;
    busy.current = true;
    setState({ kind: "working", removal: command.action === removeMemberAction });
    try {
      await recover(command);
    } finally {
      busy.current = false;
    }
  }

  function createInvitation() {
    const invitedUserId = normalizeInvitationAdultId(adult);
    if (!invitedUserId) {
      setState({ kind: "notice", message: "Enter the recipient’s StoryTime adult ID." });
      return;
    }
    void manage({
      action: "invitations:createInvitation",
      payload: { profileId, invitedUserId, requestId: createChapterBoundaryRequestId() },
    });
  }

  const blocked =
    state.kind === "working" ||
    state.kind === "confirmRemoval" ||
    state.kind === "check" ||
    state.kind === "retry";
  const checkingRemoval =
    (state.kind === "check" || state.kind === "retry") &&
    state.command.action === removeMemberAction;
  const canRetry =
    state.kind === "retry" &&
    (state.command.action === removeMemberAction
      ? matchesCurrentAssignment(state.command)
      : view.kind === "ready");
  const availableCode =
    state.kind === "code" &&
    view.kind === "ready" &&
    state.expiresAt > Date.now() &&
    view.value.pending.some(({ invitationId }) => invitationId === state.invitationId);
  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Profile invitations and access
      </Text>
      {view.kind === "loading" && <SetupStatus>Checking profile invitations…</SetupStatus>}
      {view.kind === "failed" && <SetupStatus>{view.message}</SetupStatus>}
      {view.kind !== "loading" && (
        <Button
          tone="secondary"
          disabled={state.kind === "working" || state.kind === "confirmRemoval"}
          onPress={() => void reload()}
        >
          Refresh profile invitations
        </Button>
      )}
      {state.kind === "working" && (
        <SetupStatus>
          {state.removal ? "Checking the access removal…" : "Checking the invitation request…"}
        </SetupStatus>
      )}
      {state.kind === "notice" && <SetupStatus>{state.message}</SetupStatus>}
      {state.kind === "check" && !(checkingRemoval && ownershipLost) && (
        <>
          <SetupStatus>
            StoryTime couldn’t confirm the request. Check its status before trying again.
          </SetupStatus>
          <Button onPress={() => void checkAgain(state.command)}>
            {checkingRemoval ? "Check access removal" : "Check invitation request"}
          </Button>
        </>
      )}
      {state.kind === "retry" && !(checkingRemoval && ownershipLost) && (
        <>
          {state.message && <SetupStatus>{state.message}</SetupStatus>}
          <SetupStatus>
            {checkingRemoval && !canRetry
              ? "There’s no saved removal receipt yet. Refresh access or check the request again."
              : "There’s no saved receipt yet. Verify again to retry the same request."}
          </SetupStatus>
          <Button disabled={!canRetry} onPress={() => void manage(state.command, true)}>
            {checkingRemoval
              ? "Verify and retry access removal"
              : "Verify and retry invitation request"}
          </Button>
          <Button tone="secondary" onPress={() => void checkAgain(state.command)}>
            {checkingRemoval ? "Check access removal" : "Check invitation request"}
          </Button>
          {checkingRemoval && !canRetry && view.kind === "ready" && (
            <Button tone="secondary" onPress={() => setState({ kind: "idle" })}>
              Close removal request
            </Button>
          )}
        </>
      )}
      {state.kind === "code" && availableCode && (
        <SetupCard>
          <Text variant="label" accessibilityRole="header">
            Private invitation code
          </Text>
          <Text>
            Share this code privately with the intended adult. It expires{" "}
            {displayDate(state.expiresAt)}.
          </Text>
          <Text selectable accessibilityLabel={`Private invitation code: ${state.token}`}>
            {state.token}
          </Text>
          <Button tone="secondary" onPress={() => setState({ kind: "idle" })}>
            Hide private code
          </Button>
        </SetupCard>
      )}
      {view.kind === "ready" && (
        <>
          <Text>
            Management role: {view.value.role === "owner" ? "Family owner" : "Delegated guardian"}
          </Text>
          <Text>
            Invite someone you trust as an approved adult for this profile. Ask them for their
            StoryTime adult ID.
          </Text>
          <SetupField
            accessibilityLabel="Recipient adult ID"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect={false}
            textContentType="none"
            editable={!blocked}
            maxLength={128}
            value={adult}
            onChangeText={setAdult}
          />
          <Button disabled={blocked || !adult.trim()} onPress={createInvitation}>
            Verify and create private code
          </Button>
          <Text variant="label" accessibilityRole="header">
            Pending invitations
          </Text>
          {view.value.pending.length === 0 && <Text>No pending invitations.</Text>}
          {view.value.pending.map((row) => (
            <SetupCard key={row.invitationId}>
              <Text selectable>Adult ID {row.invitedUserId}</Text>
              <Text>Approved adult · Expires {displayDate(row.expiresAt)}</Text>
              <Text>Replacing the code makes the previous code unusable.</Text>
              <Button
                tone="secondary"
                disabled={blocked}
                accessibilityLabel={`Replace code for adult ${row.invitedUserId}`}
                onPress={() =>
                  void manage({
                    action: "invitations:resendInvitation",
                    payload: {
                      invitationId: row.invitationId,
                      expectedVersion: row.version,
                      requestId: createChapterBoundaryRequestId(),
                    },
                  })
                }
              >
                Replace code
              </Button>
              <Button
                tone="danger"
                disabled={blocked}
                accessibilityLabel={`Revoke pending invitation for adult ${row.invitedUserId}`}
                onPress={() =>
                  void manage({
                    action: "invitations:revokeInvitation",
                    payload: {
                      invitationId: row.invitationId,
                      expectedVersion: row.version,
                      requestId: createChapterBoundaryRequestId(),
                    },
                  })
                }
              >
                Revoke pending invitation
              </Button>
            </SetupCard>
          ))}
          <Text variant="label" accessibilityRole="header">
            Recent invitation outcomes
          </Text>
          {view.value.history.length === 0 && <Text>No recent invitation outcomes.</Text>}
          {view.value.history.map((row) => (
            <Text key={row.invitationId}>
              Adult ID {row.invitedUserId} · {row.status === "superseded" ? "Replaced" : row.status}{" "}
              · {displayDate(row.updatedAt)}
            </Text>
          ))}
          {view.value.role === "owner" && (
            <>
              <Text variant="label" accessibilityRole="header">
                Current approved adult access
              </Text>
              {view.value.adults.length === 0 && <Text>No approved adults have access.</Text>}
              {view.value.adults.map((row) => (
                <SetupCard key={row.assignmentId}>
                  <Text selectable>Adult ID {row.userId} · Approved adult</Text>
                  <Button
                    ref={restoreRemovalFocus === row.assignmentId ? removalTrigger : undefined}
                    tone="danger"
                    disabled={blocked}
                    accessibilityLabel={`Remove access for adult ${row.userId} on profile ${profileId}`}
                    onPress={() => {
                      if (!isActive() || busy.current || blocked) return;
                      setState({
                        kind: "confirmRemoval",
                        privateCode: availableCode ? state : undefined,
                        command: {
                          action: removeMemberAction,
                          payload: {
                            profileId,
                            memberUserId: row.userId,
                            assignmentId: row.assignmentId,
                            expectedUpdatedAt: row.updatedAt,
                            requestId: createChapterBoundaryRequestId(),
                          },
                        },
                      });
                    }}
                  >
                    Remove profile access
                  </Button>
                  {state.kind === "confirmRemoval" &&
                    state.command.payload.assignmentId === row.assignmentId && (
                      <SetupCard>
                        <Text variant="label" accessibilityRole="header">
                          Remove adult {row.userId} from this profile ({profileId})?
                        </Text>
                        <Text>
                          This adult will lose access to this profile and its private replays. Any
                          calls involving this adult for this profile will end. Access to other
                          profiles stays in place.
                        </Text>
                        <Button
                          ref={cancelRemoval}
                          tone="secondary"
                          onPress={() => {
                            setRestoreRemovalFocus(row.assignmentId);
                            setState(state.privateCode ?? { kind: "idle" });
                          }}
                        >
                          Cancel removal
                        </Button>
                        <Button tone="danger" onPress={() => void manage(state.command)}>
                          Verify and remove access
                        </Button>
                      </SetupCard>
                    )}
                </SetupCard>
              ))}
            </>
          )}
          {view.value.truncated && (
            <SetupStatus>Only the most recent results are shown.</SetupStatus>
          )}
        </>
      )}
    </SetupCard>
  );
}
