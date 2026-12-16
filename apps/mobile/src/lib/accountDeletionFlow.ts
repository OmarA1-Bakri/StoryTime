import type { createAccountDeletionTransport } from "./accountDeletion";
import type { ReverificationContext } from "./adultReverification";
import { createChapterBoundaryRequestId } from "./chapterBoundary";

type Transport = ReturnType<typeof createAccountDeletionTransport>;
type Eligibility = Awaited<ReturnType<Transport["eligibility"]>>["state"];
type SubmitResult = Awaited<ReturnType<ReturnType<Transport["createIntent"]>>>;

type View =
  | { kind: "idle" | "checking" | "denied" | "received" }
  | { kind: "eligibility"; state: Eligibility }
  | { kind: "confirm"; message?: string }
  | { kind: "submitting"; recovering: boolean }
  | { kind: "unconfirmed" };

type Operation = { isActive: () => boolean; markDispatched: () => void };

export function createAccountDeletionFlow(newRequestId = createChapterBoundaryRequestId) {
  let snapshot: { active: boolean; view: View } = { active: false, view: { kind: "idle" } };
  let intent: string | null = null;
  let operation: { dispatched: boolean } | null = null;
  const listeners = new Set<() => void>();

  function update(view: View, active = snapshot.active) {
    snapshot = { active, view };
    for (const listener of listeners) listener();
  }

  function begin() {
    const current = { dispatched: false };
    operation = current;
    const isActive = () => snapshot.active && operation === current;
    return {
      isActive,
      markDispatched() {
        if (isActive()) current.dispatched = true;
      },
    };
  }

  return {
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    resume() {
      if (!snapshot.active) update(snapshot.view, true);
    },
    suspend() {
      if (!snapshot.active) return;
      const { view } = snapshot;
      const retainIntent =
        view.kind === "unconfirmed" ||
        (view.kind === "submitting" && (view.recovering || operation?.dispatched));
      operation = null;
      if (!retainIntent) intent = null;
      update(
        view.kind === "received" ? view : { kind: retainIntent ? "unconfirmed" : "idle" },
        false,
      );
    },
    async check(read: (operation: Operation) => ReturnType<Transport["eligibility"]>) {
      const { active, view } = snapshot;
      if (!active || !["idle", "eligibility", "denied"].includes(view.kind)) return;
      const current = begin();
      update({ kind: "checking" });
      let state: Eligibility;
      try {
        ({ state } = await read(current));
      } catch {
        state = "unavailable";
      }
      if (!current.isActive()) return;
      operation = null;
      update({ kind: "eligibility", state });
    },
    review() {
      const { active, view } = snapshot;
      if (active && view.kind === "eligibility" && view.state === "eligible") {
        update({ kind: "confirm" });
      }
    },
    cancel() {
      if (!snapshot.active || snapshot.view.kind !== "confirm") return;
      intent = null;
      update({ kind: "eligibility", state: "eligible" });
    },
    async submit(send: (requestId: string, operation: Operation) => Promise<SubmitResult>) {
      const { active, view } = snapshot;
      if (!active || (view.kind !== "confirm" && view.kind !== "unconfirmed")) return;
      const recovering = view.kind === "unconfirmed";
      const requestId = (intent ??= newRequestId());
      const current = begin();
      update({ kind: "submitting", recovering });
      let result: SubmitResult;
      try {
        result = await send(requestId, current);
      } catch {
        result = { kind: operation?.dispatched ? "unconfirmed" : "unavailable" };
      }
      if (!current.isActive()) return;
      operation = null;
      if (result?.kind === "accepted") {
        intent = null;
        update({ kind: "received" });
      } else if (recovering || result?.kind === "unconfirmed") {
        update({ kind: "unconfirmed" });
      } else if (result?.kind === "cancelled") {
        intent = null;
        update({ kind: "eligibility", state: "eligible" });
      } else if (result?.kind === "denied") {
        intent = null;
        update({ kind: "denied" });
      } else {
        update({
          kind: "confirm",
          message:
            result?.kind === "verification"
              ? result.message
              : "StoryTime could not start your request. Try again.",
        });
      }
    },
  };
}

export type AccountDeletionFlow = ReturnType<typeof createAccountDeletionFlow>;

export function createAccountDeletionSession() {
  let current: { context: ReverificationContext; flow: AccountDeletionFlow } | null = null;

  return {
    select(context: ReverificationContext) {
      if (
        current?.context.userId === context.userId &&
        current.context.sessionId === context.sessionId
      ) {
        return current.flow;
      }
      current?.flow.suspend();
      const flow = createAccountDeletionFlow();
      current = { context, flow };
      return flow;
    },
    clear(context?: ReverificationContext) {
      if (
        !current ||
        (context &&
          (current.context.userId !== context.userId ||
            current.context.sessionId !== context.sessionId))
      ) {
        return;
      }
      current.flow.suspend();
      current = null;
    },
  };
}

export const accountDeletionSession = createAccountDeletionSession();
