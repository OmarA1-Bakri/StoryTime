import { createAccountDeletionTransport } from "../../lib/accountDeletion";
import type { AccountDeletionFlow } from "../../lib/accountDeletionFlow";
import type {
  ReverificationClerkSession,
  ReverificationContext,
} from "../../lib/adultReverification";
import {
  AdultReverificationProvider,
  useAdultReverification,
} from "../profile/AdultReverification";
import { SetupCard, SetupStatus } from "../profile/SetupControls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";

type RequestProps = {
  environment: "development" | "test";
  convexUrl: string;
  context: ReverificationContext;
  getToken: ReverificationClerkSession["getToken"];
  usesConvexAudience: boolean;
  flow: AccountDeletionFlow;
  view: ReturnType<AccountDeletionFlow["snapshot"]>["view"];
};

const eligibilityMessages = {
  ownership_required: "Resolve any family or child profile ownership before requesting removal.",
  membership_review: "Your active family memberships need review before you can request removal.",
  unavailable: "StoryTime could not check whether you can request account removal. Try again.",
};

export function AccountDeletionPanel(props: RequestProps) {
  return (
    <AdultReverificationProvider>
      <RequestControls {...props} />
    </AdultReverificationProvider>
  );
}

function RequestControls({
  environment,
  convexUrl,
  context,
  getToken,
  usesConvexAudience,
  flow,
  view,
}: RequestProps) {
  const { runWithProof } = useAdultReverification();
  function transport(isActive: () => boolean, markDispatched?: () => void) {
    return createAccountDeletionTransport({
      environment,
      convexUrl,
      context,
      getContext: () => (isActive() ? context : null),
      isActive,
      getToken,
      usesConvexAudience,
      fetch: (url, init) => {
        markDispatched?.();
        return fetch(url, init);
      },
    });
  }
  const check = () => void flow.check(({ isActive }) => transport(isActive).eligibility());
  const submit = () =>
    void flow.submit((requestId, { isActive, markDispatched }) =>
      transport(isActive, markDispatched).createIntent(runWithProof, () => requestId)(),
    );

  if (view.kind === "received") return null;
  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Account removal
      </Text>
      {view.kind === "idle" ? (
        <Button tone="secondary" onPress={check}>
          Check account removal eligibility
        </Button>
      ) : null}
      {view.kind === "checking" ? <SetupStatus>Checking your account…</SetupStatus> : null}
      {view.kind === "eligibility" && view.state === "eligible" ? (
        <Button tone="secondary" onPress={flow.review}>
          Review account removal
        </Button>
      ) : null}
      {view.kind === "eligibility" && view.state !== "eligible" ? (
        <>
          <Text accessibilityRole="alert">{eligibilityMessages[view.state]}</Text>
          <Button tone="secondary" onPress={check}>
            Check eligibility again
          </Button>
        </>
      ) : null}
      {view.kind === "denied" ? (
        <>
          <Text accessibilityRole="alert">
            This adult session could not request account removal.
          </Text>
          <Button tone="secondary" onPress={check}>
            Check eligibility again
          </Button>
        </>
      ) : null}
      {view.kind === "confirm" ? (
        <>
          <SetupStatus>
            If StoryTime accepts your request, access to this adult account and its private family
            content freezes immediately while account removal remains pending. A record of the
            request is kept without family content.
          </SetupStatus>
          <Text>Review any privacy exports you need before continuing.</Text>
          {view.message ? <Text accessibilityRole="alert">{view.message}</Text> : null}
          <Button tone="danger" onPress={submit}>
            Confirm request and verify my account
          </Button>
          <Button tone="secondary" onPress={flow.cancel}>
            Cancel account removal request
          </Button>
        </>
      ) : null}
      {view.kind === "submitting" ? (
        <SetupStatus>
          {view.recovering
            ? "Checking the same removal request…"
            : "Verifying your account and sending the request…"}
        </SetupStatus>
      ) : null}
      {view.kind === "unconfirmed" ? (
        <>
          <Text accessibilityRole="alert">
            StoryTime couldn’t confirm whether it received your request. Verify again to retry the
            same request.
          </Text>
          <Button tone="danger" onPress={submit}>
            Verify again and retry request
          </Button>
        </>
      ) : null}
    </SetupCard>
  );
}
