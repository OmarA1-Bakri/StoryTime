import { ConvexError } from "convex/values";
import type { Device } from "./accountSettings";
import { prepareCallPush, type CallPushPermission } from "./callPushRegistration";

export type CallPushIntent = "refresh" | "enable" | "disable";
type Permission = CallPushPermission | "unavailable" | "error";
type State =
  | { kind: "loading"; intent: CallPushIntent }
  | { kind: "ready"; device: Device | null; permission: Permission; retry: "refresh" | "enable" }
  | { kind: "failure"; reason: "denied" | "stale" | "error" };

type Current = () => boolean;
type Command<Token> = { intent: CallPushIntent; current: Current; token?: Token };
export type CallPushWrite =
  | { intent: "enable"; device: Device | null; token: string }
  | { intent: "refresh"; device: Device; token: string }
  | { intent: "disable"; device: Device; token: null };
export type CallPushWriteResult =
  { kind: "saved"; device: Device } | { kind: "permission"; permission: CallPushPermission };

// Keep an already dispatched registration ahead of new work even if the adult shell remounts.
export function createCallPushSerial() {
  let tail = Promise.resolve();
  return (work: () => Promise<void>) => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };
}

function failure(error: unknown): State {
  const data: unknown = error instanceof ConvexError ? error.data : null;
  const code = data && typeof data === "object" && "code" in data ? data.code : undefined;
  switch (code) {
    case "device_version_conflict":
      return { kind: "failure", reason: "stale" };
    case "authentication_required":
    case "adult_not_registered":
    case "account_quarantined":
    case "child_mode_locked":
    case "device_binding_conflict":
    case "device_environment_mismatch":
    case "device_session_required":
    case "device_unavailable":
    case "device_revoked":
      return { kind: "failure", reason: "denied" };
    default:
      return { kind: "failure", reason: "error" };
  }
}

export function createCallPushRefresh<Token>(deps: {
  platform: "ios" | "android";
  available: boolean;
  active: Current;
  serialize: ReturnType<typeof createCallPushSerial>;
  watchForeground: (change: (active: boolean) => void) => () => void;
  watchRotation: (rotate: (token: Token) => void) => () => void;
  readDevice: (current: Current) => Promise<Device | null>;
  update: (write: CallPushWrite, current: Current) => Promise<CallPushWriteResult | null>;
  readPermission: () => Promise<CallPushPermission>;
  prepareChannel: () => Promise<void>;
  askPermission: () => Promise<void>;
  getExpoToken: (token?: Token) => Promise<unknown>;
}) {
  let state: State = { kind: "loading", intent: "refresh" };
  const subscribers = new Set<() => void>();
  let owner: object | null = null;
  let foreground = false;
  let revision = 0;
  let running: Command<Token> | null = null;
  let explicit: Command<Token> | null = null;
  let refresh: Command<Token> | null = null;

  function publish(next: State) {
    state = next;
    for (const subscriber of subscribers) subscriber();
  }

  async function execute(command: Command<Token>, current: Current) {
    const { intent } = command;
    const retry = intent === "enable" ? "enable" : "refresh";
    const device = await deps.readDevice(current);
    if (!current()) return;
    if (device && (device.status !== "active" || device.platform !== deps.platform)) {
      publish({ kind: "failure", reason: "denied" });
      return;
    }
    const ready = (value: Device | null, permission: Permission) => {
      if (current()) publish({ kind: "ready", device: value, permission, retry });
    };
    if (intent === "disable" && device?.hasPushReference) {
      const updated = await deps.update({ intent, device, token: null }, current);
      if (current() && updated?.kind === "saved") {
        ready(updated.device, deps.available ? await readPermission() : "unavailable");
      }
      return;
    }
    if (!deps.available) {
      ready(device, "unavailable");
      return;
    }
    let prepared: Awaited<ReturnType<typeof prepareCallPush>>;
    try {
      prepared = await prepareCallPush({
        intent: intent === "enable" ? "enable" : "refresh",
        optedIn: device?.hasPushReference === true,
        isCurrent: current,
        readPermission: deps.readPermission,
        prepareChannel: deps.prepareChannel,
        askPermission: deps.askPermission,
        getExpoToken: () => deps.getExpoToken(command.token),
      });
    } catch {
      ready(device, "error");
      return;
    }
    if (!current() || prepared.kind === "inactive") return;
    if (prepared.kind === "permission") {
      ready(device, prepared.permission);
      return;
    }
    const token = prepared.token;
    const write =
      intent === "enable"
        ? ({ intent, device, token } as const)
        : device?.hasPushReference
          ? ({ intent: "refresh", device, token } as const)
          : null;
    // The exact device version from the read fences an opt-out or revocation during preparation.
    if (!write) return;
    const updated = await deps.update(write, current);
    if (updated?.kind === "saved") ready(updated.device, "allowed");
    if (updated?.kind === "permission") ready(device, updated.permission);
  }

  async function readPermission(): Promise<Permission> {
    try {
      return await deps.readPermission();
    } catch {
      return "error";
    }
  }

  function active() {
    return owner !== null && foreground && deps.active();
  }

  function drain() {
    if (running || !active()) return;
    const command = explicit ?? refresh;
    if (!command) return;
    if (explicit) explicit = null;
    else refresh = null;
    const started = revision;
    const current = () => active() && revision === started && command.current();
    running = command;
    void deps
      .serialize(async () => {
        if (!current()) return;
        const before = state;
        if (command.intent !== "refresh") publish({ kind: "loading", intent: command.intent });
        try {
          await execute(command, current);
        } catch (error) {
          if (current()) publish(failure(error));
        }
        if (active() && state.kind === "loading" && command.intent !== "refresh") publish(before);
      })
      .finally(() => {
        running = null;
        drain();
      });
  }

  function requestRefresh(token?: Token) {
    if (!active()) return;
    refresh = { intent: "refresh", current: () => true, token: token ?? refresh?.token };
    drain();
  }

  return {
    snapshot: () => state,
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    run(intent: CallPushIntent, current: Current) {
      if (!active() || !current()) return;
      if (intent === "refresh") {
        requestRefresh();
        return;
      }
      if (explicit || (running && running.intent !== "refresh" && running.current())) return;
      // Give the explicit change priority over silent work that has not reached the server.
      revision += 1;
      explicit = { intent, current };
      drain();
    },
    mount() {
      const mounted = {};
      owner = mounted;
      const onForeground = (next: boolean) => {
        if (owner !== mounted || foreground === next) return;
        foreground = next;
        if (next) requestRefresh();
        else {
          revision += 1;
          explicit = null;
          refresh = null;
        }
      };
      const unwatchForeground = deps.watchForeground(onForeground);
      const unwatchRotation = deps.available
        ? deps.watchRotation((token) => {
            if (owner === mounted) requestRefresh(token);
          })
        : undefined;
      onForeground(deps.active());
      return () => {
        if (owner !== mounted) return;
        owner = null;
        foreground = false;
        revision += 1;
        explicit = null;
        refresh = null;
        unwatchForeground();
        unwatchRotation?.();
      };
    },
  };
}
