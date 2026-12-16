import { AsyncLocalStorage } from "node:async_hooks";
import type { CompositionObservation } from "../../../../packages/validators/src/chapterComposition";

const MAX_OBSERVATIONS = 128;
const MAX_CPU_MICROS = 86_400_000_000;
const REQUEST_TIMEOUT_MS = 500;
const FINISH_TIMEOUT_MS = 1_000;

type SendCompute = (
  observations: CompositionObservation[],
  sealed: boolean,
  signal: AbortSignal,
) => Promise<boolean>;

type Observe = (stage: CompositionObservation["stage"], cpuMicros: number | null) => void;

const context = new AsyncLocalStorage<{ active(): boolean; observe: Observe }>();

export function compositionComputeActive(): boolean {
  return context.getStore()?.active() ?? false;
}

export const observeCompositionChild: Observe = (stage, cpuMicros) => {
  context.getStore()?.observe(stage, cpuMicros);
};

export function createCompositionCompute(send: SendCompute, authority?: AbortSignal) {
  const delivery = new AbortController();
  const deliverySignal = authority
    ? AbortSignal.any([authority, delivery.signal])
    : delivery.signal;
  const observations: CompositionObservation[] = [];
  let overflow = false;
  let closing = false;
  let sentCount = 0;
  let sentSeal = false;
  let pending: Promise<void> | undefined;

  async function transmit(snapshot: CompositionObservation[], sealed: boolean) {
    const timeout = new AbortController();
    const signal = AbortSignal.any([deliverySignal, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
    let onAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      return await Promise.race([send(snapshot, sealed, signal), aborted]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async function drain() {
    try {
      while (!deliverySignal.aborted && observations.length > 0) {
        const sealed = closing && !overflow;
        if (sentCount === observations.length && sentSeal === sealed) break;
        const snapshot = observations.slice();
        sentCount = snapshot.length;
        sentSeal = sealed;
        let accepted = await transmit(snapshot, sealed);
        if (accepted === undefined && !deliverySignal.aborted)
          accepted = await transmit(snapshot, sealed);
        // Refusal only ends reporting. The lifecycle commands still determine job authority.
        if (accepted === false) delivery.abort();
      }
    } finally {
      pending = undefined;
    }
  }

  function schedule() {
    pending ??= Promise.resolve().then(drain);
    return pending;
  }

  const scope = {
    active: () => !closing && !overflow && !deliverySignal.aborted,
    observe: ((stage, cpuMicros) => {
      if (!scope.active()) return;
      if (observations.length === MAX_OBSERVATIONS) {
        overflow = true;
        return;
      }
      const measured =
        cpuMicros !== null &&
        Number.isSafeInteger(cpuMicros) &&
        cpuMicros >= 0 &&
        cpuMicros <= MAX_CPU_MICROS;
      observations.push({ stage, cpuMicros: measured ? cpuMicros : null });
      void schedule();
    }) satisfies Observe,
  };

  return {
    run<Args extends unknown[], Result>(work: (...args: Args) => Result, ...args: Args): Result {
      return context.run(scope, work, ...args);
    },
    async finish(): Promise<void> {
      if (closing) return pending;
      closing = true;
      if (observations.length === 0 || deliverySignal.aborted) return pending;
      const timer = setTimeout(() => delivery.abort(), FINISH_TIMEOUT_MS);
      try {
        await schedule();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
