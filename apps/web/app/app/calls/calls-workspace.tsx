"use client";

import { useAuth, useReverification } from "@clerk/nextjs";
import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  acceptAdultRecordingNotice,
  acknowledgeIncomingCall,
  answerForegroundCall,
  confirmAdultLobbyHandoff,
  leaveAdultLobbyCall,
  loadAdultLobbyCall,
  loadCallDetail,
  loadCallRecipients,
  loadCallsInbox,
  loadCallsWorkspace,
  prepareAdultLobbyHandoff,
  reconcileWebHandoff,
  refuseAdultRecordingNotice,
  registerCallsDevice,
  startForegroundCall,
  verifyAdultLobbyCall,
} from "./actions";
import { childModePath, submitBrowserHandoff } from "../child-mode/pending";
import {
  CallInboxController,
  CallServerFailure,
  classifyCall,
  isChapterSurfaceOpen,
  isIncomingCall,
  isLobbySurfaceOpen,
  receiptHint,
  sameSession,
  unwrap,
} from "./model";
import { LobbyController, requestLobbyToken } from "./lobby";
import { createLiveKitMediaAdapter } from "./livekit";
import { ChapterPanel } from "./chapter-panel";
import type {
  CallCommand,
  CallFailure,
  CallInboxState,
  CallPhase,
  CallTransport,
  CallView,
} from "./model";
import type {
  AdultLobbyView,
  LobbyCommandResult,
  LobbyState,
  LobbyTrack,
  LobbyTransport,
  RecordingDecisionResult,
} from "./lobby";

const failureCopy: Record<CallFailure, string> = {
  account_changed: "Your adult account changed. Reload calls before continuing.",
  denied: "This adult account can’t access that call or family.",
  session: "Your adult session is no longer valid. Reload calls and sign in again.",
  device: "Register this browser before making or receiving calls.",
  unavailable: "The call service is unavailable right now. Try again.",
  offline: "This browser is offline. Calls pause until it reconnects.",
  invalid: "That call request isn’t valid. Refresh the inbox and try again.",
  stale: "This call changed. The latest state is shown.",
  expired: "This call has expired.",
  authority: "Consent or family authority changed, so this call can’t continue.",
  conflict: "Another call is already open for this child profile.",
  recipient: "Choose an adult who can receive a call for this child profile.",
  transition: "That action isn’t available for this call anymore.",
  not_ready: "This browser hasn’t received the call yet. Keep the page visible.",
  claimed: "Another approved device answered this call first.",
  recent_auth: "StoryTime needs a recent adult verification before this lobby action can continue.",
  rate_limited: "Too many recent adult verification attempts. Wait a minute and try again.",
  closed: "This lobby or recording step is closed. Refresh the call outcome.",
  media: "Camera or microphone access was denied or unavailable. Allow both and try again.",
};

const phaseCopy: Record<CallPhase, { title: string; detail: string }> = {
  pending: {
    title: "Call request saved",
    detail: "The other adult has not received a foreground notification yet.",
  },
  notifying: {
    title: "Notifying the other adult",
    detail: "StoryTime is preparing the call for their registered device.",
  },
  receiving: {
    title: "Incoming call",
    detail:
      "This browser is receiving the call. Keep this page visible so StoryTime can confirm receipt.",
  },
  ringing_outgoing: {
    title: "Calling",
    detail: "This call is ringing on the other adult’s registered device.",
  },
  incoming: {
    title: "Incoming call",
    detail:
      "This browser received the call while the page is visible. Accepting opens the unrecorded adult lobby.",
  },
  ringing_elsewhere: {
    title: "Ringing on another device",
    detail: "This call is currently ringing on another approved device for your account.",
  },
  accepted: {
    title: "Call accepted",
    detail:
      "The other adult accepted. Open the unrecorded adult lobby below to continue; this browser does not start recording.",
  },
  accepted_local: {
    title: "You accepted",
    detail:
      "This browser answered the call. Open the unrecorded adult lobby below; recording stays off until a separate committed handoff.",
  },
  answered_elsewhere: {
    title: "Answered on another device",
    detail: "Another approved device answered this call. This browser did not accept it.",
  },
  active: {
    title: "Unrecorded adult lobby",
    detail:
      "Only the two adults are present. No child participant exists and recording stays off until both adults accept the notice and handoff commits.",
  },
  chapter_active: {
    title: "Chapter recording",
    detail:
      "The private chapter room is active. Recording status, story choices, Stop recording and help are in the chapter room below.",
  },
  reconnecting: {
    title: "Reconnecting to the chapter",
    detail:
      "This browser lost its signed chapter connection. Use the chapter room below to rejoin; StoryTime verifies the same room and current authority before any new camera or microphone permission.",
  },
  chapter: {
    title: "Handoff confirmed",
    detail: "You can check access to the chapter waiting room below.",
  },
  ending: { title: "Call ending", detail: "The call is closing." },
  ended: { title: "Call ended", detail: "This call is over." },
  declined: { title: "Call declined", detail: "The call was declined before it started." },
  missed: { title: "Call missed", detail: "The call was not answered before it expired." },
  cancelled: { title: "Call cancelled", detail: "The call was cancelled before it started." },
  expired: { title: "Call expired", detail: "The answer window closed before this call started." },
  failed: { title: "Call failed", detail: "StoryTime could not deliver this call." },
};

const chapterRecordingCopy = {
  title: "Chapter recording",
  detail:
    "The same private chapter room stays connected here. Recording status, stop and help controls are shown below.",
};

const phaseLabel: Record<CallPhase, string> = {
  pending: "Pending",
  notifying: "Notifying",
  receiving: "Receiving",
  ringing_outgoing: "Ringing",
  incoming: "Incoming",
  ringing_elsewhere: "Ringing elsewhere",
  accepted: "Accepted",
  accepted_local: "Accepted",
  answered_elsewhere: "Answered elsewhere",
  active: "Active",
  chapter_active: "Chapter recording",
  reconnecting: "Reconnecting",
  chapter: "Handoff confirmed",
  ending: "Ending",
  ended: "Ended",
  declined: "Declined",
  missed: "Missed",
  cancelled: "Cancelled",
  expired: "Expired",
  failed: "Failed",
};

const expiryFormat = new Intl.DateTimeFormat("en", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "UTC",
});

function expiryLabel(expiresAt: number) {
  return `${expiryFormat.format(new Date(expiresAt))} UTC`;
}

function successCopy(kind: "start" | CallCommand) {
  switch (kind) {
    case "start":
      return "Call request sent. The other adult must answer on their registered device.";
    case "accept":
      return "You accepted the call. Open the unrecorded adult lobby to continue.";
    case "decline":
      return "You declined the call.";
    case "cancel":
      return "The call was cancelled.";
  }
}

export function CallsWorkspace({ sessionId }: { sessionId: string }) {
  const { isLoaded, sessionId: currentSession } = useAuth();
  const transport = useMemo<CallTransport>(
    () => ({
      workspace: async () => unwrap(await loadCallsWorkspace(sessionId)),
      registerDevice: async () => unwrap(await registerCallsDevice(sessionId)),
      inbox: async () => unwrap(await loadCallsInbox(sessionId)),
      detail: async (callId) => unwrap(await loadCallDetail(sessionId, callId)),
      recipients: async (familyId, profileId) =>
        unwrap(await loadCallRecipients(sessionId, familyId, profileId)),
      acknowledge: async (input) => unwrap(await acknowledgeIncomingCall(sessionId, input)),
      create: async (input) => unwrap(await startForegroundCall(sessionId, input)),
      answer: async (input) => unwrap(await answerForegroundCall(sessionId, input)),
    }),
    [sessionId],
  );
  const [controller] = useState(
    () =>
      new CallInboxController({
        transport,
        // Deterministic first render for hydration; the online effect below applies the browser state.
        online: true,
      }),
  );
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener),
    [controller],
  );
  const getSnapshot = useCallback(() => controller.getState(), [controller]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const now = useCallClock(state.inbox, controller);
  const observedRinging = useRef(new Set<string>());
  const mounted = useRef(false);

  useEffect(() => {
    const sync = () => {
      void controller.setForeground(document.visibilityState === "visible");
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [controller]);

  useEffect(() => {
    const online = () => void controller.setOnline(true);
    const offline = () => void controller.setOnline(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    void controller.setOnline(navigator.onLine);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, [controller]);

  useEffect(() => {
    mounted.current = true;
    void controller.loadWorkspace();
    return () => {
      mounted.current = false;
      // StrictMode runs cleanup and setup again synchronously. Disposing in a microtask keeps a
      // real unmount safe without bricking the controller during that development double-invoke.
      queueMicrotask(() => {
        if (!mounted.current) controller.dispose();
      });
    };
  }, [controller]);

  useEffect(() => {
    if (!isLoaded) return;
    if (!sameSession(sessionId, currentSession)) controller.accountChanged();
  }, [controller, currentSession, isLoaded, sessionId]);

  useEffect(() => {
    if (!state.foreground || !state.device) return;
    const timer = window.setInterval(() => void controller.refreshInbox(), 5_000);
    return () => window.clearInterval(timer);
  }, [controller, state.device, state.foreground]);

  useEffect(() => {
    for (const call of state.inbox) {
      if (call.role === "recipient" && call.status === "RINGING") {
        observedRinging.current.add(call.callId);
      }
    }
  }, [state.inbox]);

  if (!isLoaded) {
    return (
      <div className="calls-panel" role="status">
        Checking your adult account…
      </div>
    );
  }

  if (state.accountChanged || !sameSession(sessionId, currentSession)) {
    return (
      <div className="calls-panel">
        <h2>Adult account changed</h2>
        <p role="alert">{failureCopy.account_changed}</p>
        <button type="button" onClick={() => window.location.reload()}>
          Reload calls
        </button>
      </div>
    );
  }

  return (
    <>
      <section className="calls-hero" aria-labelledby="calls-intro-title">
        <div>
          <p className="dashboardEyebrow">Foreground call inbox</p>
          <h1 id="calls-intro-title">Start with the adults first.</h1>
          <p>
            Register this browser to receive calls or invite another trusted adult. An accepted call
            opens an explicitly unrecorded adult lobby. Camera and microphone start only after you
            join it. Chapter recording starts later, only in the private chapter room and only after
            the server confirms both sides, consent and the recording notice.
          </p>
        </div>
        <div className="calls-constellation" aria-hidden="true">
          <i />
          <i />
          <span>Adult connection</span>
        </div>
      </section>

      {!state.online ? (
        <p className="calls-offline" role="alert">
          You’re offline. Calls pause until this browser reconnects.
        </p>
      ) : null}

      <Feedback state={state} controller={controller} />

      <div className="calls-grid">
        <div className="calls-column">
          <DevicePanel state={state} controller={controller} />
          <InboxPanel
            sessionId={sessionId}
            state={state}
            controller={controller}
            now={now}
            observedRinging={observedRinging}
          />
        </div>
        <aside className="calls-column" aria-label="Call controls">
          <StartPanel state={state} controller={controller} />
          <section className="calls-panel calls-boundary" aria-labelledby="calls-boundary-title">
            <h2 id="calls-boundary-title">What this preview does</h2>
            <ul>
              <li>Foreground only: polling pauses when this tab is hidden.</li>
              <li>Camera and microphone start only when you explicitly join the adult lobby.</li>
              <li>
                The adult lobby is unrecorded. Chapter recording starts only in the private chapter
                room after the server verifies both sides.
              </li>
              <li>Only a visible incoming card can acknowledge receipt.</li>
            </ul>
            <Link href="/child-privacy">Review the safety boundary</Link>
          </section>
        </aside>
      </div>

      <footer className="calls-footer">
        <Link href="/app/family" prefetch={false}>
          Family setup
        </Link>
        <Link href="/demo">Illustrated demo</Link>
        <Link href="/app" prefetch={false}>
          Adult workspace
        </Link>
      </footer>
    </>
  );
}

function Feedback({
  state,
  controller,
}: {
  state: CallInboxState;
  controller: CallInboxController;
}) {
  const message = state.commandFailure
    ? failureCopy[state.commandFailure]
    : state.lastSuccess
      ? successCopy(state.lastSuccess)
      : state.acknowledgementFailure
        ? "This browser couldn’t confirm that it received the call. Keep the page visible."
        : null;
  if (!message) return null;
  return (
    <div className="calls-feedback">
      {state.commandFailure ? (
        <p role="alert">{message}</p>
      ) : (
        <p role="status" aria-live="polite">
          {message}
        </p>
      )}
      <button
        type="button"
        className="calls-link-button"
        onClick={() => controller.clearFeedback()}
      >
        Dismiss
      </button>
    </div>
  );
}

function DevicePanel({
  state,
  controller,
}: {
  state: CallInboxState;
  controller: CallInboxController;
}) {
  const needsRegistration = !state.device || state.inboxFailure === "device";
  const busy = state.registering;
  return (
    <section className="calls-panel" aria-labelledby="calls-device-title" aria-busy={busy}>
      <div className="calls-panel-heading">
        <div>
          <p className="dashboardEyebrow">This browser</p>
          <h2 id="calls-device-title">Call registration</h2>
        </div>
        {state.device?.status === "active" && !needsRegistration ? (
          <span className="calls-status calls-status--ok">
            <i aria-hidden="true" />
            Registered
          </span>
        ) : null}
      </div>
      {needsRegistration ? (
        <>
          <p>
            Calls are bound to your signed-in adult session. Register this browser explicitly before
            it can send or receive a foreground call.
          </p>
          <button
            type="button"
            disabled={busy || !state.online}
            onClick={() => void controller.registerDevice()}
          >
            {busy ? "Registering this browser…" : "Register this browser"}
          </button>
        </>
      ) : (
        <p role="status">This browser is registered for calls on your current adult session.</p>
      )}
      {state.registrationFailure ? (
        <p role="alert">{failureCopy[state.registrationFailure]}</p>
      ) : null}
    </section>
  );
}

function InboxPanel({
  sessionId,
  state,
  controller,
  now,
  observedRinging,
}: {
  sessionId: string;
  state: CallInboxState;
  controller: CallInboxController;
  now: number;
  observedRinging: { current: Set<string> };
}) {
  const calls = state.inboxStatus === "ready" ? state.inbox : [];
  const incomingCount = calls.filter(isIncomingCall).length;

  return (
    <section className="calls-panel" aria-labelledby="calls-inbox-title">
      <div className="calls-panel-heading">
        <div>
          <p className="dashboardEyebrow">Inbox</p>
          <h2 id="calls-inbox-title">Calls for this browser</h2>
        </div>
        <span className="calls-status">{calls.length} shown</span>
      </div>
      <p className="calls-sr-only" role="status" aria-live="assertive">
        {incomingCount === 1
          ? "One incoming call is waiting for an answer."
          : incomingCount > 1
            ? `${incomingCount} incoming calls are waiting for an answer.`
            : ""}
      </p>

      {!state.device ? (
        <p className="calls-hint">Register this browser to check for calls.</p>
      ) : state.inboxStatus === "loading" || state.inboxStatus === "idle" ? (
        <p role="status">Checking for calls…</p>
      ) : state.inboxStatus === "error" ? (
        <div>
          <p role="alert">{failureCopy[state.inboxFailure ?? "unavailable"]}</p>
          <button
            type="button"
            disabled={!state.online}
            onClick={() => void controller.refreshInbox()}
          >
            Retry inbox
          </button>
        </div>
      ) : calls.length === 0 ? (
        <p role="status">No calls right now. A new foreground call will appear here.</p>
      ) : (
        <ul className="calls-list">
          {calls.map((call) => (
            <CallCard
              key={call.callId}
              call={call}
              sessionId={sessionId}
              state={state}
              controller={controller}
              now={now}
              observedRinging={observedRinging.current.has(call.callId)}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function OutgoingProfile({
  state,
  controller,
}: {
  state: CallInboxState;
  controller: CallInboxController;
}) {
  const profileId = useId();
  if (!state.workspace || state.workspaceFailure) {
    if (state.loadingWorkspace) {
      return (
        <div aria-busy="true">
          <p role="status">Loading your family spaces…</p>
        </div>
      );
    }
    if (state.workspaceFailure) {
      return (
        <div>
          <h2>Family spaces unavailable</h2>
          <p role="alert">{failureCopy[state.workspaceFailure]}</p>
          {state.workspaceFailure === "denied" ? (
            <Link className="calls-inline-link" href="/app/family" prefetch={false}>
              Review family access
            </Link>
          ) : null}
          <button
            type="button"
            disabled={!state.online}
            onClick={() => void controller.loadWorkspace()}
          >
            Retry family spaces
          </button>
        </div>
      );
    }
    return (
      <div aria-busy="true">
        <p role="status">Checking your family spaces…</p>
      </div>
    );
  }

  if (state.workspace.profiles.length === 0) {
    return (
      <div>
        <h2>Family setup needed</h2>
        <p>Starting a call requires a verified child profile and an accepted family notice.</p>
        <Link className="calls-inline-link" href="/app/family" prefetch={false}>
          Open family setup
        </Link>
      </div>
    );
  }

  const families = new Map(
    state.workspace.families.map((family, index) => [family.familyId, `Family ${index + 1}`]),
  );
  const activeProfile = state.workspace.profiles.find(
    (profile) => profile.profileId === state.selectedProfileId,
  );
  return (
    <div className="calls-field">
      <label htmlFor={profileId}>Child profile</label>
      <select
        id={profileId}
        value={state.selectedProfileId ?? ""}
        onChange={(event) => {
          const profile = state.workspace?.profiles.find(
            (candidate) => candidate.profileId === event.target.value,
          );
          if (profile) void controller.selectProfile(profile.familyId, profile.profileId);
        }}
      >
        {!state.selectedProfileId ? <option value="">Choose a child profile</option> : null}
        {state.workspace.profiles.map((profile) => (
          <option key={profile.profileId} value={profile.profileId}>
            {profile.displayName} — {families.get(profile.familyId) ?? "Family"}
          </option>
        ))}
      </select>
      {activeProfile ? (
        <p className="calls-hint">
          Calling for {activeProfile.displayName}. Recipients are limited to adults who can receive
          this profile’s calls.
        </p>
      ) : null}
    </div>
  );
}

function StartPanel({
  state,
  controller,
}: {
  state: CallInboxState;
  controller: CallInboxController;
}) {
  const recipientField = useId();
  const [recipientAdultId, setRecipientAdultId] = useState("");
  const available = state.recipients.some((recipient) => recipient.adultId === recipientAdultId);
  const selected = available ? recipientAdultId : (state.recipients[0]?.adultId ?? "");
  const busy = state.command?.kind === "start";
  const inboxReady = state.inboxStatus === "ready";
  const disabled = busy || state.command !== null || !state.online || !state.device || !inboxReady;

  useEffect(() => {
    if (recipientAdultId && !state.recipients.some((item) => item.adultId === recipientAdultId)) {
      setRecipientAdultId("");
    }
  }, [recipientAdultId, state.recipients]);

  return (
    <section className="calls-panel" aria-labelledby="calls-start-title" aria-busy={busy}>
      <p className="dashboardEyebrow">New call</p>
      <h2 id="calls-start-title">Invite another adult</h2>
      <OutgoingProfile state={state} controller={controller} />
      {!state.selectedProfileId || state.workspaceFailure ? null : !state.device ? (
        <p>Register this browser first. Calls are sent from this registered adult device.</p>
      ) : state.inboxStatus === "error" ? (
        <p role="alert">
          The call inbox must be reachable before a new call can start. Retry the inbox above.
        </p>
      ) : !inboxReady ? (
        <p role="status">Checking the call inbox before a new call can start…</p>
      ) : state.recipientsStatus === "loading" ? (
        <p role="status">Checking who can receive this child’s calls…</p>
      ) : state.recipientsStatus === "error" ? (
        <p role="alert">{failureCopy[state.recipientsFailure ?? "unavailable"]}</p>
      ) : state.recipients.length === 0 ? (
        <>
          <p>No other adult can receive calls for this child profile yet.</p>
          <Link className="calls-inline-link" href="/app/family" prefetch={false}>
            Review family access
          </Link>
        </>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (selected) void controller.startCall(selected);
          }}
        >
          <div className="calls-field">
            <label htmlFor={recipientField}>Who should receive the call?</label>
            <select
              id={recipientField}
              value={selected}
              onChange={(event) => setRecipientAdultId(event.target.value)}
            >
              {state.recipients.map((recipient) => (
                <option key={recipient.adultId} value={recipient.adultId}>
                  {recipient.label}
                </option>
              ))}
            </select>
          </div>
          <button type="submit" disabled={disabled || !selected}>
            {busy ? "Sending call request…" : "Start call"}
          </button>
          <p className="calls-hint">
            This sends a timed foreground request only. It does not start audio, video or recording.
          </p>
        </form>
      )}
    </section>
  );
}

function CallCard({
  call,
  sessionId,
  state,
  controller,
  now,
  observedRinging,
}: {
  call: CallView;
  sessionId: string;
  state: CallInboxState;
  controller: CallInboxController;
  now: number;
  observedRinging: boolean;
}) {
  const card = useRef<HTMLLIElement>(null);
  const [observedHandoff, setObservedHandoff] = useState(false);
  const onHandoff = useCallback(() => setObservedHandoff(true), []);
  const presentation = classifyCall(call, {
    now,
    locallyAccepted: Boolean(state.locallyAccepted[call.callId]),
    observedRinging,
  });
  const incoming = isIncomingCall(call);
  const busy =
    state.command !== null &&
    (state.command.callId === call.callId || state.command.kind === "start");
  const receipt = receiptHint(call, state.receivedCalls);
  const lobbyOpen = isLobbySurfaceOpen(call);
  const chapterOpen = isChapterSurfaceOpen(call);
  const phase = lobbyOpen && observedHandoff ? "chapter" : presentation.phase;
  const copy =
    chapterOpen && call.status !== "HANDOFF_CONFIRMED" ? chapterRecordingCopy : phaseCopy[phase];
  const detail =
    call.childSafetyRequested && phase === "cancelled"
      ? "The call was cancelled after a child safety request."
      : copy.detail;

  useEffect(() => {
    if (!incoming || !call.canAcknowledge || presentation.expired) return;
    const node = card.current;
    if (!node) return;
    let intersecting = false;

    const isVisible = () => {
      if (document.visibilityState !== "visible") return false;
      const rect = node.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < (window.innerHeight || 0) &&
        rect.left < (window.innerWidth || 0)
      );
    };
    const acknowledge = () => {
      if (intersecting && isVisible()) {
        void controller.acknowledge(call.callId, call.version);
      }
    };

    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            (entries) => {
              intersecting = entries.some(
                (entry) => entry.isIntersecting && entry.intersectionRatio > 0,
              );
              acknowledge();
            },
            { threshold: 0 },
          );
    if (observer) {
      observer.observe(node);
    } else {
      intersecting = true;
      acknowledge();
    }
    document.addEventListener("visibilitychange", acknowledge);
    window.addEventListener("focus", acknowledge);
    return () => {
      observer?.disconnect();
      document.removeEventListener("visibilitychange", acknowledge);
      window.removeEventListener("focus", acknowledge);
    };
  }, [
    call.callId,
    call.canAcknowledge,
    call.version,
    controller,
    incoming,
    presentation.expired,
    state.inbox,
  ]);

  const actionsDisabled = busy || !state.online || state.command !== null;
  const expiry =
    !presentation.expired && ["CREATED", "NOTIFYING", "RINGING"].includes(call.status) ? (
      <p className="calls-expiry">
        Expires{" "}
        <time dateTime={new Date(call.expiresAt).toISOString()}>{expiryLabel(call.expiresAt)}</time>
      </p>
    ) : null;

  return (
    <li
      ref={card}
      className={`call-card${
        presentation.phase === "incoming" || presentation.phase === "receiving"
          ? " call-card--incoming"
          : ""
      }`}
      data-phase={phase}
    >
      <div className="call-card-head">
        <span className={`calls-status calls-status--${call.role}`}>
          {call.role === "caller" ? "Outgoing" : "Incoming"}
        </span>
        <span className="calls-status">{phaseLabel[phase]}</span>
      </div>
      <h3>{copy.title}</h3>
      <p>{detail}</p>
      {expiry}
      {receipt ? (
        <p className="calls-hint" data-receipt={receipt}>
          {receipt === "received"
            ? "This browser confirmed receipt of the call. The latest server state is shown."
            : "Receipt is recorded only while this card is visible in the foreground."}
        </p>
      ) : null}
      {lobbyOpen ? (
        <LobbyPanel
          call={call}
          sessionId={sessionId}
          cancelling={busy && state.command?.kind === "cancel"}
          onHandoff={onHandoff}
        />
      ) : null}
      <div className="call-actions">
        {presentation.canAccept && call.role === "recipient" ? (
          <button
            type="button"
            disabled={actionsDisabled}
            onClick={() => void controller.answer(call.callId, "accept", call.version)}
          >
            {busy && state.command?.kind === "accept" ? "Accepting…" : "Accept"}
          </button>
        ) : null}
        {presentation.canDecline && call.role === "recipient" ? (
          <button
            type="button"
            className="calls-secondary"
            disabled={actionsDisabled}
            onClick={() => void controller.answer(call.callId, "decline", call.version)}
          >
            {busy && state.command?.kind === "decline" ? "Declining…" : "Decline"}
          </button>
        ) : null}
        {presentation.canCancel ? (
          <button
            type="button"
            className="calls-secondary"
            disabled={actionsDisabled}
            onClick={() => void controller.answer(call.callId, "cancel", call.version)}
          >
            {busy && state.command?.kind === "cancel" ? "Cancelling…" : "Cancel call"}
          </button>
        ) : null}
      </div>
    </li>
  );
}

type LobbyResult<T> =
  { ok: true; value: T } | { ok: false; reason: CallFailure; [key: string]: unknown };

const lobbySuccessCopy: Record<"verify" | "accept" | "refuse" | "handoff" | "leave", string> = {
  verify: "Trusted caller verified on the server. Handoff remains a separate step.",
  accept: "Your recording decision is recorded. Both adults must accept before handoff.",
  refuse: "You refused recording. The lobby closes without recording or child participation.",
  handoff:
    "Handoff committed on the server. Lobby media stopped and recording was not started here.",
  leave: "You left the unrecorded lobby and local media stopped.",
};

const lobbyStatusCopy: Partial<Record<CallView["status"], string>> = {
  ACCEPTED: "Accepted — lobby not joined",
  JOINING: "Joining the unrecorded lobby",
  ADULT_LOBBY: "Both adults in the unrecorded lobby",
  ADULT_VERIFIED: "Trusted caller verified",
  HANDOFF_CONFIRMED: "Handoff confirmed",
  ACTIVE: "Past the adult lobby",
  RECONNECTING: "Reconnecting",
};

function LobbyPanel({
  call,
  sessionId,
  cancelling,
  onHandoff,
}: {
  call: CallView;
  sessionId: string;
  cancelling: boolean;
  onHandoff: () => void;
}) {
  const heading = useId();
  const callerField = useId();
  const [permission, setPermission] = useState(false);
  const [callerConfirmed, setCallerConfirmed] = useState(false);
  const { sessionId: currentSession } = useAuth();
  const verifyChallenge = useReverification(
    (attempt: () => Promise<LobbyResult<LobbyCommandResult>>) => attempt(),
  );
  const handoffChallenge = useReverification(
    (attempt: () => ReturnType<typeof prepareAdultLobbyHandoff>) => attempt(),
  );
  const handoffController = useRef<LobbyController | null>(null);
  const [media] = useState(() => createLiveKitMediaAdapter());
  const transport = useMemo<LobbyTransport>(
    () => ({
      view: async (callId) => unwrap(await loadAdultLobbyCall(sessionId, callId)),
      token: (input) => requestLobbyToken(input),
      leave: async (input) => unwrap(await leaveAdultLobbyCall(sessionId, input)),
      accept: async (input) => unwrap(await acceptAdultRecordingNotice(sessionId, input)),
      refuse: async (input) => unwrap(await refuseAdultRecordingNotice(sessionId, input)),
      verify: async (input) => {
        let attempts = 0;
        try {
          return unwrap(
            await verifyChallenge(async () =>
              verifyAdultLobbyCall(sessionId, input, attempts++ === 0),
            ),
          );
        } catch (error) {
          throw isReverificationCancelledError(error)
            ? new CallServerFailure("recent_auth")
            : error;
        }
      },
      handoff: async (input) => {
        let attempts = 0;
        try {
          unwrap(
            await handoffChallenge(() => prepareAdultLobbyHandoff(sessionId, attempts++ === 0)),
          );
          const controller = handoffController.current;
          if (!controller) throw new CallServerFailure("stale");
          controller.assertHandoffReady(input);
          const intent = { callId: input.callId, requestId: input.requestId };
          const outcome = await submitBrowserHandoff(
            sessionId,
            intent,
            async () => {
              controller.assertHandoffReady(input);
              const receipt = unwrap(await confirmAdultLobbyHandoff(sessionId, input));
              if (receipt.recording !== "HANDOFF_CONFIRMED") throw new CallServerFailure("stale");
              return receipt;
            },
            async () => unwrap(await reconcileWebHandoff(sessionId, intent)),
            () => controller.closeForHandoff(),
          );
          if (outcome.state === "committed") {
            window.location.replace(childModePath);
            if (outcome.receipt) return outcome.receipt;
          }
          // A fenced request needs a new request ID on the next deliberate handoff attempt.
          if (outcome.state === "cancelled") throw new CallServerFailure("stale");
          if (outcome.state === "busy") throw new CallServerFailure("conflict");
          throw new CallServerFailure("unavailable");
        } catch (error) {
          throw isReverificationCancelledError(error)
            ? new CallServerFailure("recent_auth")
            : error;
        }
      },
    }),
    [handoffChallenge, sessionId, verifyChallenge],
  );
  const [controller] = useState(
    () => new LobbyController({ callId: call.callId, transport, media }),
  );
  useLayoutEffect(() => {
    handoffController.current = controller;
    return () => {
      handoffController.current = null;
    };
  }, [controller]);
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener),
    [controller],
  );
  const getSnapshot = useCallback(() => controller.getState(), [controller]);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    void controller.refresh();
    return () => {
      mounted.current = false;
      // StrictMode replays effects synchronously; dispose only after a real unmount.
      queueMicrotask(() => {
        if (!mounted.current) controller.dispose();
      });
    };
  }, [controller]);

  useEffect(() => {
    const sync = () => controller.setForeground(document.visibilityState === "visible");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, [controller]);

  useEffect(() => {
    const online = () => controller.setOnline(true);
    const offline = () => controller.setOnline(false);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    controller.setOnline(navigator.onLine);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
    };
  }, [controller]);

  useEffect(() => {
    if (!currentSession || currentSession === sessionId) return;
    controller.accountChanged();
  }, [controller, currentSession, sessionId]);

  const status = state.view?.status;
  const chapterOpen = isChapterSurfaceOpen(call) || status === "HANDOFF_CONFIRMED";
  const [lobbyClosed, setLobbyClosed] = useState(false);
  useLayoutEffect(() => {
    if (!chapterOpen) return;
    onHandoff();
    let current = true;
    void controller.closeForHandoff().then(() => {
      if (current) setLobbyClosed(true);
    });
    return () => {
      current = false;
    };
  }, [controller, chapterOpen, onHandoff]);

  useEffect(() => {
    if (!state.foreground || state.accountChanged || chapterOpen) return;
    // An empty projection is an eligibility answer, and a failed first read has an explicit
    // retry. Neither benefits from an unbounded background poll.
    if (state.phase === "empty" || (state.phase === "error" && state.view === null)) return;
    if (
      ["ENDING", "ENDED", "DECLINED", "MISSED", "CANCELLED", "EXPIRED", "FAILED"].includes(
        status ?? "",
      )
    ) {
      return;
    }
    const timer = window.setInterval(() => void controller.refresh(), 3_000);
    return () => window.clearInterval(timer);
  }, [
    controller,
    chapterOpen,
    state.accountChanged,
    state.foreground,
    state.phase,
    state.view,
    status,
  ]);

  if (chapterOpen) {
    if (call.role === "recipient") {
      return <p role="status">Checking the story room…</p>;
    }
    return (
      <ChapterPanel
        callId={call.callId}
        sessionId={sessionId}
        cancelling={cancelling}
        lobbyClosed={lobbyClosed}
        callStatus={call.status}
      />
    );
  }

  const view = state.view;
  const inLobby =
    view !== null && ["JOINING", "ADULT_LOBBY", "ADULT_VERIFIED"].includes(view.status);

  return (
    <section
      className="calls-lobby"
      aria-labelledby={heading}
      aria-busy={state.phase === "loading" || state.refreshing || state.joining}
      data-lobby-call={call.callId}
      data-lobby-phase={state.phase}
      data-lobby-status={view?.status ?? "NONE"}
      data-lobby-version={view?.version}
      data-lobby-authority={view?.authorityRevision}
      data-lobby-role={view?.role}
      data-lobby-media={state.media.connection}
      data-lobby-remote-present={view?.remotePresent}
      data-lobby-nearby-present={view?.nearbyPresent}
      data-lobby-remote-accepted={view?.remoteAccepted}
      data-lobby-nearby-accepted={view?.nearbyAccepted}
    >
      <div className="calls-lobby-heading">
        <div>
          <p className="dashboardEyebrow">Unrecorded adult lobby</p>
          <h4 id={heading}>Adults first. Recording off.</h4>
        </div>
        <span className="calls-status calls-status--incoming">
          <i aria-hidden="true" />
          Unrecorded
        </span>
      </div>
      <p className="calls-lobby-boundary">
        No child identity, child media, transcription or chapter recording exists here. The server
        owns presence, verification, recording decisions and handoff.
      </p>

      {state.phase === "loading" ? (
        <p role="status">Checking the unrecorded adult lobby…</p>
      ) : state.phase === "empty" ? (
        <div>
          {state.lastSuccess === "leave" ? (
            <p role="status">
              You left the unrecorded lobby. This browser’s camera and microphone are stopped.
            </p>
          ) : (
            <p role="status">
              This call isn’t reachable as an adult lobby for this account and registered device, or
              the lobby has not been opened for this call.
            </p>
          )}
          <button type="button" onClick={() => void controller.refresh()}>
            Retry lobby
          </button>
        </div>
      ) : state.phase === "error" && !view ? (
        <div>
          <p role="alert">{failureCopy[state.failure ?? "unavailable"]}</p>
          <button type="button" disabled={!state.online} onClick={() => void controller.refresh()}>
            Retry lobby
          </button>
        </div>
      ) : view ? (
        <>
          <p className="calls-lobby-status" role="status" aria-live="polite">
            Server: <strong>{lobbyStatusCopy[view.status] ?? view.status}</strong> · version{" "}
            {view.version} · authority {view.authorityRevision} ·{" "}
            {view.role === "nearby" ? "nearby supervisor" : "remote adult"}
          </p>
          <ul className="calls-presence" aria-label="Server-confirmed lobby presence">
            <PresenceItem
              label={view.role === "remote" ? "You (remote adult)" : "Remote adult"}
              present={view.remotePresent}
            />
            <PresenceItem
              label={view.role === "nearby" ? "You (nearby supervisor)" : "Nearby supervisor"}
              present={view.nearbyPresent}
            />
          </ul>

          {state.lastSuccess === "refuse" ? (
            <div className="calls-lobby-committed" role="status">
              <p>
                <strong>Recording was refused by the server.</strong> The lobby closed before any
                recording or child participation. This browser’s camera and microphone are stopped.
              </p>
            </div>
          ) : (
            <>
              <LobbyMediaPanel
                view={view}
                state={state}
                controller={controller}
                permission={permission}
                setPermission={setPermission}
              />
              <LobbyRecordingPanel view={view} state={state} controller={controller} />
              <LobbyHandoffPanel
                view={view}
                state={state}
                controller={controller}
                callerField={callerField}
                callerConfirmed={callerConfirmed}
                setCallerConfirmed={setCallerConfirmed}
              />
            </>
          )}

          {!inLobby && view.canLeave ? (
            <p className="calls-hint">
              You can leave this lobby at any time. Leaving stops this browser’s camera and
              microphone.
            </p>
          ) : null}
          <button
            type="button"
            className="calls-secondary calls-lobby-refresh"
            onClick={() => void controller.refresh()}
          >
            Refresh lobby
          </button>
        </>
      ) : (
        <p role="status">Checking the unrecorded adult lobby…</p>
      )}
      {state.commandFailure ? (
        <div className="calls-lobby-feedback">
          <p role="alert">{failureCopy[state.commandFailure]}</p>
          <button
            type="button"
            className="calls-link-button"
            onClick={() => controller.clearFeedback()}
          >
            Dismiss
          </button>
        </div>
      ) : null}
      {state.lastSuccess ? (
        <p role="status" aria-live="polite">
          {lobbySuccessCopy[state.lastSuccess]}
        </p>
      ) : null}
    </section>
  );
}

function PresenceItem({ label, present }: { label: string; present: boolean }) {
  return (
    <li data-present={present}>
      <span aria-hidden="true">{present ? "●" : "○"}</span> {label}:{" "}
      {present ? "in the lobby" : "not in the lobby"}
    </li>
  );
}

function LobbyMediaPanel({
  view,
  state,
  controller,
  permission,
  setPermission,
}: {
  view: AdultLobbyView;
  state: LobbyState;
  controller: LobbyController;
  permission: boolean;
  setPermission: (value: boolean) => void;
}) {
  const permissionField = useId();
  const [confirmingLeave, setConfirmingLeave] = useState(false);
  const connected = state.media.connection === "connected";
  const live = state.media.connection !== "idle";
  const canJoin =
    (view.canJoin || connected) &&
    !state.joining &&
    state.command?.kind !== "handoff" &&
    (state.media.connection === "idle" || state.media.connection === "disconnected");

  const mediaMessage =
    state.media.connection === "requesting"
      ? "Requesting camera and microphone permission…"
      : state.media.connection === "connecting"
        ? "Connecting lobby media. Nothing is recorded."
        : state.media.connection === "reconnecting"
          ? "Media is reconnecting. Server presence and authority stay authoritative."
          : state.media.connection === "disconnected"
            ? "Lobby media is disconnected. Reconnect or leave; recording stays off."
            : state.media.connection === "connected"
              ? "Connected. This lobby is not recorded."
              : "Camera and microphone are stopped.";

  return (
    <div className="calls-lobby-media">
      {live ? (
        <div className="calls-tiles">
          <LobbyVideoTile track={state.media.localVideo} label="You" muted />
          <LobbyVideoTile track={state.media.remoteVideo} label="Other adult" muted />
          <LobbyAudioTrack track={state.media.remoteAudio} />
        </div>
      ) : null}
      <p role="status" aria-live="polite" className="calls-hint">
        {mediaMessage}
      </p>
      {state.mediaFailure ? <p role="alert">{failureCopy[state.mediaFailure]}</p> : null}

      {state.leftLocally && state.lastSuccess !== "leave" ? (
        <div className="calls-lobby-join">
          <p role="status">
            Your camera and microphone are stopped. The server has not confirmed your exit yet.
          </p>
          <button type="button" onClick={() => void controller.leave()}>
            Retry leaving lobby
          </button>
        </div>
      ) : !connected ? (
        <div className="calls-lobby-join">
          <label className="calls-check" htmlFor={permissionField}>
            <input
              id={permissionField}
              type="checkbox"
              checked={permission}
              disabled={state.joining || !canJoin}
              onChange={(event) => setPermission(event.target.checked)}
            />
            I agree to use my camera and microphone in this unrecorded adult lobby.
          </label>
          <button
            type="button"
            disabled={!permission || !canJoin || !state.online}
            onClick={() => void controller.join({ permission })}
          >
            {state.joining
              ? "Opening the unrecorded lobby…"
              : state.media.connection === "disconnected"
                ? "Rejoin unrecorded lobby"
                : "Enter unrecorded lobby"}
          </button>
          {!view.canJoin && state.media.connection === "idle" ? (
            <p className="calls-hint">
              Waiting for this device and call to become eligible, or for the other adult to open
              the lobby first.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="calls-media-controls">
          <button
            type="button"
            className="calls-secondary"
            disabled={state.command?.kind === "handoff"}
            aria-pressed={state.media.microphoneEnabled}
            onClick={() => void controller.setMicrophoneEnabled(!state.media.microphoneEnabled)}
          >
            {state.media.microphoneEnabled ? "Turn microphone off" : "Turn microphone on"}
          </button>
          <button
            type="button"
            className="calls-secondary"
            disabled={state.command?.kind === "handoff"}
            aria-pressed={state.media.cameraEnabled}
            onClick={() => void controller.setCameraEnabled(!state.media.cameraEnabled)}
          >
            {state.media.cameraEnabled ? "Turn camera off" : "Turn camera on"}
          </button>
          <button
            type="button"
            className="calls-secondary"
            disabled={state.command?.kind === "handoff"}
            onClick={() => void controller.retryMedia()}
          >
            Reconnect media
          </button>
        </div>
      )}
      {(view.canLeave || live) && !(state.leftLocally && state.lastSuccess === "leave") ? (
        confirmingLeave ? (
          <div className="calls-media-controls">
            <p role="status">Leaving stops your camera and microphone immediately.</p>
            <button
              type="button"
              onClick={() => {
                setConfirmingLeave(false);
                void controller.leave();
              }}
            >
              Confirm leave lobby
            </button>
            <button
              type="button"
              className="calls-secondary"
              onClick={() => setConfirmingLeave(false)}
            >
              Stay in the lobby
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="calls-secondary"
            onClick={() => setConfirmingLeave(true)}
          >
            Leave unrecorded lobby
          </button>
        )
      ) : null}
    </div>
  );
}

function LobbyVideoTile({
  track,
  label,
  muted,
}: {
  track: LobbyTrack | null;
  label: string;
  muted?: boolean;
}) {
  const element = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    if (!track) {
      node.srcObject = null;
      return;
    }
    track.attach(node);
    return () => track.detach(node);
  }, [track]);
  return (
    <figure className="calls-tile">
      <video ref={element} autoPlay playsInline muted={muted} aria-label={`${label} camera`} />
      <figcaption>{track ? label : `${label} — camera off`}</figcaption>
    </figure>
  );
}

function LobbyAudioTrack({ track }: { track: LobbyTrack | null }) {
  const element = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    if (!track) {
      node.srcObject = null;
      return;
    }
    track.attach(node);
    return () => track.detach(node);
  }, [track]);
  return <audio ref={element} autoPlay aria-label="Other adult microphone" />;
}

function LobbyRecordingPanel({
  view,
  state,
  controller,
}: {
  view: AdultLobbyView;
  state: LobbyState;
  controller: LobbyController;
}) {
  const [confirmingRefusal, setConfirmingRefusal] = useState(false);
  if (!view.noticeVersion) return null;
  const waiting = state.command?.kind === "accept" || state.command?.kind === "refuse";
  return (
    <div className="calls-recording">
      <h5>
        Recording notice <span>{view.noticeVersion}</span>
      </h5>
      <p>
        Recording is off in this lobby. A later chapter recording needs both adults to accept this
        notice and the nearby supervisor to commit handoff. Accepting here records a decision only;
        it never starts recording in this browser.
      </p>
      <ul className="calls-decisions" aria-label="Recording decisions">
        <li data-accepted={view.remoteAccepted}>
          {view.role === "remote" ? "You (remote adult)" : "Remote adult"}:{" "}
          {view.remoteAccepted ? "accepted" : "not accepted"}
        </li>
        <li data-accepted={view.nearbyAccepted}>
          {view.role === "nearby" ? "You (nearby supervisor)" : "Nearby supervisor"}:{" "}
          {view.nearbyAccepted ? "accepted" : "not accepted"}
        </li>
      </ul>
      {view.canAccept ? (
        <button type="button" disabled={waiting} onClick={() => void controller.acceptRecording()}>
          {state.command?.kind === "accept"
            ? "Recording decision saving…"
            : "Accept recording notice"}
        </button>
      ) : null}
      {view.canRefuse ? (
        confirmingRefusal ? (
          <div>
            <p role="alert">Refusing recording ends this call. No child can join.</p>
            <button
              type="button"
              disabled={waiting}
              onClick={() => {
                setConfirmingRefusal(false);
                void controller.refuseRecording();
              }}
            >
              {state.command?.kind === "refuse" ? "Refusing…" : "Confirm refuse recording"}
            </button>
            <button
              type="button"
              className="calls-secondary"
              onClick={() => setConfirmingRefusal(false)}
            >
              Keep recording off and stay
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="calls-secondary"
            disabled={waiting}
            onClick={() => setConfirmingRefusal(true)}
          >
            Refuse recording and end
          </button>
        )
      ) : null}
      {!view.canAccept && !view.canRefuse ? (
        <p className="calls-hint">
          {view.remoteAccepted && view.nearbyAccepted
            ? "Both decisions are accepted. Handoff is a separate server command."
            : "Waiting for the current recording decision window."}
        </p>
      ) : null}
    </div>
  );
}

function LobbyHandoffPanel({
  view,
  state,
  controller,
  callerField,
  callerConfirmed,
  setCallerConfirmed,
}: {
  view: AdultLobbyView;
  state: LobbyState;
  controller: LobbyController;
  callerField: string;
  callerConfirmed: boolean;
  setCallerConfirmed: (value: boolean) => void;
}) {
  if (view.role === "remote") {
    if (view.status === "ADULT_VERIFIED" || view.status === "ADULT_LOBBY") {
      return (
        <p className="calls-hint">
          {view.status === "ADULT_VERIFIED"
            ? "The nearby supervisor verified you. Handoff is waiting for their separate command."
            : "The nearby supervisor verifies the trusted caller before handoff can be committed."}
        </p>
      );
    }
    return null;
  }
  if (!view.canVerify && !view.canHandoff && view.status !== "ADULT_VERIFIED") return null;
  return (
    <div className="calls-verify">
      {view.canVerify ? (
        <>
          <h5>Verify the trusted caller</h5>
          <p>
            Confirm the remote adult is the person you expected. This prompts a separate Clerk
            session challenge; the server binds the proof to this exact call, version and request
            ID.
          </p>
          <label className="calls-check" htmlFor={callerField}>
            <input
              id={callerField}
              type="checkbox"
              checked={callerConfirmed}
              onChange={(event) => setCallerConfirmed(event.target.checked)}
            />
            I confirm the remote adult is the trusted caller I expected.
          </label>
          <button
            type="button"
            disabled={!callerConfirmed || state.command !== null}
            onClick={() => void controller.verifyLobby()}
          >
            {state.command?.kind === "verify" ? "Verifying…" : "Verify trusted caller"}
          </button>
        </>
      ) : null}
      {view.status === "ADULT_VERIFIED" && !view.canHandoff ? (
        <p role="status">
          Caller verified. Both recording acceptances are required before handoff.
        </p>
      ) : null}
      {view.canHandoff ? (
        <>
          <h5>Commit child handoff</h5>
          <p>
            Both recording decisions are accepted and the caller is verified. Your camera and
            microphone stop before the Clerk challenge and stay off if handoff does not complete.
            You can turn them back on from the lobby controls.
          </p>
          <button
            type="button"
            disabled={state.command !== null || state.joining}
            onClick={() => void controller.confirmHandoff()}
          >
            {state.command?.kind === "handoff" ? "Committing handoff…" : "Confirm child handoff"}
          </button>
        </>
      ) : null}
    </div>
  );
}

/** Re-render at the earliest answer deadline so expiry copy appears without a busy timer. */
function useCallClock(calls: readonly CallView[], controller: CallInboxController) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const deadlines = calls
      .filter((call) => ["CREATED", "NOTIFYING", "RINGING"].includes(call.status))
      .map((call) => call.expiresAt)
      .filter((deadline) => deadline > Date.now());
    if (deadlines.length === 0) return;
    const next = Math.min(...deadlines);
    const timer = window.setTimeout(
      () => {
        setNow(Date.now());
        void controller.refreshInbox();
      },
      Math.min(Math.max(next - Date.now() + 50, 0), 2_147_483_647),
    );
    return () => window.clearTimeout(timer);
  }, [calls, controller]);
  return now;
}
