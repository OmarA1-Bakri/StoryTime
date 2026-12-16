import { useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { createAccountStatusCheck } from "../../lib/accountDeletion";
import { createSettingsScope } from "../../lib/accountSettings";
import { SetupCard, SetupStatus } from "../profile/SetupControls";
import { Button } from "../ui/Button";
import { Screen } from "../ui/Screen";
import { Text } from "../ui/Text";
import { SessionSignOut } from "./AccountSettingsPanels";

type RemovalReceiptProps = {
  signOut: () => Promise<void>;
  review?: { refresh?: "checking" | "unavailable"; checkStatus: () => void };
};

export function AccountRemovalReceipt({
  scope,
  signOut,
  review,
}: RemovalReceiptProps & {
  scope: ReturnType<typeof createSettingsScope>;
}) {
  return (
    <>
      <SetupCard>
        <Text variant="label" accessibilityRole="header">
          {review ? "Account removal needs review" : "Account removal requested"}
        </Text>
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite">
          {review
            ? "Access to your StoryTime account is frozen. Account removal is incomplete. Contact StoryTime support for help."
            : "Access to your StoryTime account is frozen. Account removal is pending."}
        </Text>
        {review ? (
          <>
            {review.refresh === "unavailable" ? (
              <Text accessibilityRole="alert">StoryTime couldn’t check your account status.</Text>
            ) : null}
            <Button
              tone="secondary"
              loading={review.refresh === "checking"}
              loadingLabel="Checking status…"
              onPress={review.checkStatus}
            >
              Check status
            </Button>
          </>
        ) : null}
      </SetupCard>
      <SessionSignOut scope={scope} signOut={signOut} />
    </>
  );
}

export function AccountStatusGate({
  pending,
  read,
  isAdult,
  signOut,
  children,
}: {
  pending: boolean;
  read: Parameters<typeof createAccountStatusCheck>[0];
  isAdult: () => boolean;
  signOut: () => Promise<void>;
  children: ReactNode;
}) {
  const [check] = useState(() => createAccountStatusCheck(read, isAdult));
  const status = useSyncExternalStore(check.subscribe, check.snapshot);
  useLayoutEffect(() => {
    if (pending) return;
    void check.check();
    return check.suspend;
  }, [check, pending]);

  // The router keeps the pending lobby mounted under its handoff shield.
  if (pending || status.state === "active") return children;
  return (
    <Screen>
      {status.state === "quarantined" || status.state === "review_required" ? (
        <RecoveredReceipt
          signOut={() => check.signOut(signOut)}
          review={
            status.state === "review_required"
              ? { refresh: status.refresh, checkStatus: () => void check.check() }
              : undefined
          }
        />
      ) : status.state === "unavailable" ? (
        <SetupCard>
          <Text accessibilityRole="alert">StoryTime couldn’t check your account status.</Text>
          <Button tone="secondary" onPress={() => void check.check()}>
            Retry account status
          </Button>
        </SetupCard>
      ) : (
        <SetupStatus>Checking your account status…</SetupStatus>
      )}
    </Screen>
  );
}

function RecoveredReceipt(props: RemovalReceiptProps) {
  const [scope, setScope] = useState<ReturnType<typeof createSettingsScope> | null>(null);
  useLayoutEffect(() => {
    const current = createSettingsScope();
    setScope(current);
    return current.close;
  }, []);
  return scope ? <AccountRemovalReceipt scope={scope} {...props} /> : null;
}
