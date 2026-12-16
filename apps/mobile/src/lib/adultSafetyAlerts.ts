import { makeFunctionReference } from "convex/server";
import { parseCallSummary, type CallId } from "./foregroundCalls";

export const pendingSafetyAlerts = makeFunctionReference<"query", Record<string, never>, unknown>(
  "callInbox:pendingSafetyAlerts",
);
export const acknowledgeSafetyAlert = makeFunctionReference<
  "mutation",
  { callId: CallId },
  unknown
>("callInbox:acknowledgeSafetyAlert");

type SafetyAlert = { callId: CallId; childSafetyRequested: true };

export function parseAdultSafetyAlerts(value: unknown): SafetyAlert[] | null {
  if (!Array.isArray(value)) return null;
  const alerts: SafetyAlert[] = [];
  const seen = new Set<CallId>();
  for (const item of value as unknown[]) {
    const call = parseCallSummary(item);
    if (
      !call ||
      typeof item !== "object" ||
      item === null ||
      !("childSafetyRequested" in item) ||
      item.childSafetyRequested !== true ||
      Object.keys(item).length !== 2 ||
      seen.has(call.callId)
    ) {
      return null;
    }
    seen.add(call.callId);
    alerts.push({ callId: call.callId, childSafetyRequested: true });
  }
  return alerts;
}

type Snapshot = {
  notices: SafetyAlert[] | undefined;
  readFailed: boolean;
  dismissing: CallId | null;
  dismissalFailed: CallId | null;
};

const initial: Snapshot = {
  notices: undefined,
  readFailed: false,
  dismissing: null,
  dismissalFailed: null,
};

export function createAdultSafetyAlerts(transport: {
  read: () => Promise<unknown>;
  acknowledge: (callId: CallId) => Promise<unknown>;
}) {
  let state = initial;
  let mount: symbol | undefined;
  let readVersion = 0;
  const listeners = new Set<() => void>();

  function update(patch: Partial<Snapshot>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  async function refresh() {
    const scope = mount;
    if (!scope) return;
    const version = ++readVersion;
    if (state.readFailed) update({ readFailed: false });
    try {
      const notices = parseAdultSafetyAlerts(await transport.read());
      if (!notices) throw new Error("Invalid safety alerts");
      if (mount === scope && version === readVersion) update({ notices });
    } catch {
      if (mount === scope && version === readVersion) update({ readFailed: true });
    }
  }

  return {
    start() {
      const scope = Symbol();
      mount = scope;
      return () => {
        if (mount !== scope) return;
        mount = undefined;
        update(initial);
      };
    },
    snapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    async dismiss(callId: CallId) {
      const scope = mount;
      if (!scope || state.dismissing || state.notices?.[0]?.callId !== callId) return;
      update({ dismissing: callId, dismissalFailed: null });
      try {
        const result = await transport.acknowledge(callId);
        if (
          typeof result !== "object" ||
          result === null ||
          !("ok" in result) ||
          result.ok !== true ||
          Object.keys(result).length !== 1
        ) {
          throw new Error("Invalid safety acknowledgment");
        }
      } catch {
        if (mount === scope) update({ dismissing: null, dismissalFailed: callId });
        return;
      }
      if (mount !== scope) return;
      update({
        notices: state.notices?.filter((notice) => notice.callId !== callId),
        dismissing: null,
      });
      await refresh();
    },
  };
}
