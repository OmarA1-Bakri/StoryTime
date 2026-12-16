import { childModeStateSchema, type ChildModeState } from "@storytime/validators/src/recentAuth";
import { createCallRequestId, type CallId } from "./foregroundCalls";

export type ChildHandoffIntent = { callId: CallId; requestId: string };

export type ChildModeLock = Extract<ChildModeState, { state: "child" }>;

export type ChildSafetyAction = "stop" | "help";
export type ChildSafetyRequest = {
  callId: CallId;
  lockId: string;
  expectedRevision: number;
  requestId: string;
  action: ChildSafetyAction;
};
type ChildSafetyState = { kind: "sending" | "accepted" | "failed"; request: ChildSafetyRequest };

export type ChildModeGateState =
  | { kind: "checking" | "pending" | "unavailable" }
  | { kind: "adult"; resetNavigation: boolean }
  | { kind: "child"; lock: ChildModeLock; safety?: ChildSafetyState };

export function parseChildHandoffIntent(value: unknown): ChildHandoffIntent | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("callId" in value) ||
    !("requestId" in value) ||
    !opaqueId(value.callId) ||
    !opaqueId(value.requestId) ||
    Object.keys(value).length !== 2
  ) {
    return null;
  }
  return { callId: value.callId as CallId, requestId: value.requestId };
}

function opaqueId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

type ChildModeDependencies = {
  loadIntent: () => Promise<ChildHandoffIntent | null>;
  saveIntent: (intent: ChildHandoffIntent) => Promise<void>;
  clearIntent: () => Promise<void>;
  pauseLobby: (intent: ChildHandoffIntent) => Promise<void>;
  read: () => Promise<unknown>;
  reconcile: (intent: ChildHandoffIntent) => Promise<unknown>;
};

export type RunChildHandoff = <Result>(
  intent: ChildHandoffIntent,
  send: () => Promise<Result>,
) => Promise<Result>;

export type PauseLobby = () => Promise<void>;

export async function withinChildModeDeadline<Result>(run: () => Promise<Result>, failure: string) {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error(failure)), 12_000);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

export function createHandoffLobby() {
  let lobby: { callId: CallId; pause: PauseLobby } | null = null;
  return {
    registerPause(callId: CallId, pause: PauseLobby) {
      const bound = { callId, pause };
      lobby = bound;
      return () => {
        if (lobby === bound) lobby = null;
      };
    },
    async pauseLobby({ callId }: ChildHandoffIntent) {
      const bound = lobby;
      const failure = "The nearby lobby media could not be paused";
      if (bound?.callId !== callId) throw new Error(failure);
      await withinChildModeDeadline(bound.pause, failure);
      if (lobby !== bound) throw new Error("The nearby lobby changed");
    },
  };
}

export function createChildModeGate(deps: ChildModeDependencies) {
  let state: ChildModeGateState = { kind: "checking" };
  let active = false;
  let activation = 0;
  let generation = 0;
  let handingOff = false;
  let returning = false;
  let safety: ChildSafetyState | undefined;
  let heldNavigation = false;
  let settledIntent: ChildHandoffIntent | null = null;
  let checkInFlight: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function publish(next: ChildModeGateState) {
    if (next.kind === "adult") safety = undefined;
    if (next.kind === "child" && safety) {
      if (
        safety.request.lockId !== next.lock.lockId ||
        safety.request.callId !== next.lock.callId
      ) {
        safety = undefined;
      } else {
        if (safety.kind === "sending" && safety.request.expectedRevision !== next.lock.revision) {
          safety = { ...safety, kind: "failed" };
        }
        next = { ...next, safety };
      }
    }
    state = next;
    for (const listener of listeners) listener();
  }

  function check() {
    if (!active || handingOff) return Promise.resolve();
    if (checkInFlight) return checkInFlight;

    const version = ++generation;
    const current = () => active && version === generation;
    const work = (async () => {
      try {
        const pending = await deps.loadIntent();
        if (!current()) return;
        if (pending) heldNavigation = true;
        // A separate read could finish ahead of a delayed handoff mutation. Reconciliation must
        // atomically fence this request from committing if the session is still adult.
        const ambiguous =
          pending &&
          (pending.callId !== settledIntent?.callId ||
            pending.requestId !== settledIntent.requestId);
        const mode = childModeStateSchema.parse(
          await (ambiguous ? deps.reconcile(pending) : deps.read()),
        );
        if (!current()) return;
        if (pending) await deps.clearIntent();
        if (!current()) return;
        if (mode.state === "child") {
          heldNavigation = true;
          publish({ kind: "child", lock: mode });
        } else {
          publish({ kind: "adult", resetNavigation: heldNavigation });
        }
      } catch {
        if (current()) publish({ kind: "unavailable" });
      } finally {
        if (current()) checkInFlight = null;
      }
    })();
    checkInFlight = work;
    return work;
  }

  function invalidate() {
    generation++;
    checkInFlight = null;
    if (state.kind !== "child" && state.kind !== "pending") publish({ kind: "checking" });
    return check();
  }

  const handoff: RunChildHandoff = async (intent, send) => {
    if (!active || handingOff || state.kind !== "adult") {
      throw new Error("Child mode status unavailable");
    }
    handingOff = true;
    settledIntent = null;
    heldNavigation = true;
    const at = activation;
    generation++;
    checkInFlight = null;
    publish({ kind: "pending" });
    let submitted = false;
    try {
      await deps.saveIntent(intent);
      if (!active || at !== activation) throw new Error("Handoff interrupted");
      await deps.pauseLobby(intent);
      if (!active || at !== activation) throw new Error("Handoff interrupted");
      submitted = true;
      const result = await send();
      settledIntent = intent;
      return result;
    } finally {
      if (!submitted) settledIntent = intent;
      handingOff = false;
      await check();
    }
  };

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    activate() {
      active = true;
      return check();
    },
    suspend() {
      active = false;
      activation++;
      generation++;
      checkInFlight = null;
      if (safety?.kind === "sending") safety = { ...safety, kind: "failed" };
      publish({ kind: "checking" });
    },
    invalidate,
    check,
    handoff,
    navigationReset() {
      heldNavigation = false;
    },
    async requestSafetyStop(
      lock: ChildModeLock,
      action: ChildSafetyAction,
      send: (request: ChildSafetyRequest, canSend: () => void) => Promise<unknown>,
    ) {
      const at = activation;
      const current = () =>
        active &&
        at === activation &&
        state.kind === "child" &&
        state.lock.callId === lock.callId &&
        state.lock.lockId === lock.lockId &&
        state.lock.revision === lock.revision &&
        !state.lock.canReturn;
      if (!current() || safety?.kind === "sending" || safety?.kind === "accepted") return;

      const previous = safety?.request;
      const request =
        previous?.expectedRevision === lock.revision && previous.action === action
          ? previous
          : {
              callId: lock.callId as CallId,
              lockId: lock.lockId,
              expectedRevision: lock.revision,
              requestId: createCallRequestId(),
              action,
            };
      const pending = { kind: "sending", request } as const;
      safety = pending;
      publish(state);
      let submitted = false;
      const canSend = () => {
        if (!current() || safety !== pending || submitted)
          throw new Error("Safety request expired");
        submitted = true;
      };
      try {
        const result = await withinChildModeDeadline(
          () => send(request, canSend),
          "Safety request expired",
        );
        if (
          !submitted ||
          !result ||
          typeof result !== "object" ||
          !("ok" in result) ||
          result.ok !== true ||
          Object.keys(result).length !== 1
        ) {
          throw new Error("Safety request could not be confirmed");
        }
        if (safety === pending) safety = { kind: current() ? "accepted" : "failed", request };
      } catch {
        if (safety === pending) safety = { kind: "failed", request };
      } finally {
        if (current() && safety?.request === request && safety.kind !== "sending") {
          publish(state);
          void invalidate();
        }
      }
    },
    async returnToAdult(authorize: (lock: ChildModeLock, canSend: () => void) => Promise<void>) {
      if (!active || returning || state.kind !== "child" || !state.lock.canReturn) {
        throw new Error("Adult return unavailable");
      }
      returning = true;
      const lock = state.lock;
      const at = activation;
      let submitted = false;
      try {
        try {
          await authorize(lock, () => {
            if (
              !active ||
              at !== activation ||
              state.kind !== "child" ||
              state.lock.lockId !== lock.lockId ||
              state.lock.revision !== lock.revision ||
              !state.lock.canReturn ||
              submitted
            ) {
              throw new Error("Adult return interrupted");
            }
            submitted = true;
          });
        } finally {
          if (submitted && active && at === activation) await invalidate();
        }
      } catch (error) {
        // An accepted server return remains valid when the mutation response did not arrive.
        if (!submitted || !active || at !== activation || snapshotKind() !== "adult") throw error;
      } finally {
        returning = false;
      }
      if (!submitted || !active || at !== activation || snapshotKind() !== "adult") {
        throw new Error("Adult return could not be confirmed");
      }
    },
  };

  function snapshotKind() {
    return state.kind;
  }
}
