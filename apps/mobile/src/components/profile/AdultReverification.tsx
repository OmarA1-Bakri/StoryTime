import { useAuth, useSession } from "@clerk/expo";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from "react";
import {
  AdultReverificationError,
  createAdultReverificationFlow,
  requestRecentAuthProof,
  type ReverificationChallenge,
  type ReverificationClerkSession,
  type ReverificationCommand,
  type ReverificationContext,
  type ReverificationFactorInput,
} from "../../lib/adultReverification";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { SetupCard, SetupField, SetupStatus } from "./SetupControls";

export type RunWithProof = <Result>(
  command: ReverificationCommand,
  send: (recentAuthProof: string) => Promise<Result>,
) => Promise<Result>;

const AdultReverificationContext = createContext<RunWithProof | null>(null);

async function withoutProvider(): Promise<never> {
  throw new AdultReverificationError("unavailable");
}

/**
 * Acquires the ADR-031 proof for the four protected family commands. The proof is returned only to
 * the caller's `send` callback, which must pass it straight to the matching Convex mutation. It is
 * never placed in React state, storage or logs.
 */
export function useAdultReverification(): { runWithProof: RunWithProof } {
  const runWithProof = useContext(AdultReverificationContext) ?? withoutProvider;
  return { runWithProof };
}

type PromptState = { challenge: ReverificationChallenge; busy: boolean };
type Waiter = {
  resolve: (input: ReverificationFactorInput) => void;
  reject: (error: AdultReverificationError) => void;
};

/**
 * Provides the Clerk-backed reverification prompt for the adult profile surfaces. A cancelled,
 * stale or account-switched run can never send the original command.
 */
export function AdultReverificationProvider({ children }: PropsWithChildren) {
  const { userId, sessionId } = useAuth({ treatPendingAsSignedOut: true });
  const { session } = useSession();
  const [prompt, setPrompt] = useState<PromptState | null>(null);
  const waiter = useRef<Waiter | null>(null);
  const flow = useRef<ReturnType<typeof createAdultReverificationFlow> | null>(null);
  const busy = useRef(false);
  const attempt = useRef<object | null>(null);
  const context = useRef<ReverificationContext | null>(null);
  const clerkSession = useRef<ReverificationClerkSession | null>(null);
  const contextKey = useRef("");

  const cancel = useCallback((failure: "cancelled" | "session_changed" = "cancelled") => {
    const pending = waiter.current;
    const active = flow.current;
    if (!pending && !active) return;
    waiter.current = null;
    flow.current = null;
    attempt.current = null;
    busy.current = false;
    active?.cancel();
    setPrompt(null);
    pending?.reject(new AdultReverificationError(failure));
  }, []);

  useLayoutEffect(() => {
    context.current = userId && sessionId ? { userId, sessionId } : null;
    clerkSession.current = session ? (session as unknown as ReverificationClerkSession) : null;
    const nextKey = `${userId ?? ""}:${sessionId ?? ""}`;
    if (contextKey.current !== nextKey) {
      contextKey.current = nextKey;
      if (waiter.current || flow.current) cancel("session_changed");
    }
  }, [cancel, session, sessionId, userId]);

  useLayoutEffect(() => () => cancel(), [cancel]);

  const runWithProof = useCallback<RunWithProof>(async (command, send) => {
    if (busy.current) throw new AdultReverificationError("busy");
    busy.current = true;
    const runAttempt = {};
    attempt.current = runAttempt;
    const active = createAdultReverificationFlow({
      getContext: () => context.current,
      getSession: () => clerkSession.current,
      issue: (nextCommand, sessionToken, signal) =>
        requestRecentAuthProof({ command: nextCommand, sessionToken, signal }),
    });
    flow.current = active;

    try {
      let step = await active.begin(command);
      while (step.kind === "challenge") {
        const challenge = step.challenge;
        const input = await new Promise<ReverificationFactorInput>((resolve, reject) => {
          waiter.current = { resolve, reject };
          setPrompt({ challenge, busy: false });
        });
        waiter.current = null;
        setPrompt((current) => (current ? { ...current, busy: true } : current));
        step = await active.submit(input);
      }
      if (step.kind === "failed") {
        throw new AdultReverificationError(step.failure, step.retryAfterSeconds);
      }

      // The run is finished; only an in-memory proof remains. From here the caller's mutation is
      // authorized by Convex's independent current session, which rejects a switched account.
      flow.current = null;
      if (attempt.current !== runAttempt) throw new AdultReverificationError("cancelled");
      return await send(step.recentAuthProof);
    } finally {
      flow.current = null;
      waiter.current = null;
      if (attempt.current === runAttempt) attempt.current = null;
      busy.current = false;
      setPrompt(null);
    }
  }, []);

  const submit = useCallback((input: ReverificationFactorInput) => {
    const pending = waiter.current;
    if (!pending) return;
    waiter.current = null;
    setPrompt((current) => (current ? { ...current, busy: true } : current));
    pending.resolve(input);
  }, []);

  const value = useMemo(() => runWithProof, [runWithProof]);

  return (
    <AdultReverificationContext.Provider value={value}>
      {prompt ? (
        <ReverificationPrompt
          key={`${prompt.challenge.kind}:${prompt.challenge.identifier ?? ""}`}
          prompt={prompt}
          submit={submit}
          cancel={() => cancel()}
        />
      ) : null}
      {children}
    </AdultReverificationContext.Provider>
  );
}

function ReverificationPrompt({
  prompt,
  submit,
  cancel,
}: {
  prompt: PromptState;
  submit: (input: ReverificationFactorInput) => void;
  cancel: () => void;
}) {
  const [value, setValue] = useState("");
  const code = prompt.challenge.kind !== "password";
  const filled = code ? value.trim().length > 0 : value.length > 0;
  const input = (): ReverificationFactorInput | null => {
    if (!filled) return null;
    switch (prompt.challenge.kind) {
      case "password":
        return { kind: "password", password: value };
      case "email_code":
        return { kind: "email_code", code: value };
      case "phone_code":
        return { kind: "phone_code", code: value };
    }
  };
  const submitCurrent = () => {
    const next = input();
    if (next) submit(next);
  };

  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Confirm it&apos;s you
      </Text>
      <SetupStatus>
        {prompt.busy
          ? "Verifying your adult account…"
          : prompt.challenge.kind === "password"
            ? "Enter your adult account password to continue."
            : prompt.challenge.identifier
              ? `Enter the verification code sent to ${prompt.challenge.identifier}.`
              : "Enter the verification code sent to your verified contact."}
      </SetupStatus>
      <SetupField
        accessibilityLabel={code ? "Verification code" : "Adult account password"}
        autoCapitalize="none"
        autoComplete={code ? "one-time-code" : "current-password"}
        autoCorrect={false}
        editable={!prompt.busy}
        maxLength={code ? 16 : 1_024}
        placeholder={code ? "Verification code" : "Adult account password"}
        returnKeyType="done"
        secureTextEntry={!code}
        textContentType={code ? "oneTimeCode" : "password"}
        value={value}
        onChangeText={setValue}
        onSubmitEditing={submitCurrent}
      />
      <Button
        disabled={!filled || prompt.busy}
        loading={prompt.busy}
        loadingLabel="Verifying…"
        onPress={submitCurrent}
      >
        Verify
      </Button>
      <Button tone="secondary" onPress={cancel}>
        Cancel verification
      </Button>
    </SetupCard>
  );
}
