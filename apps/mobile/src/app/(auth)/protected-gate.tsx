import { useAuth } from "@clerk/expo";
import { useConvex, useConvexAuth, useMutation } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { Link, useRouter } from "expo-router";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text as NativeText, View } from "react-native";
import { Button } from "../../components/ui/Button";
import { Screen } from "../../components/ui/Screen";
import { Text } from "../../components/ui/Text";
import {
  createNoticeSubmission,
  readNoticeReview,
  type NoticeAcceptance,
  type NoticeReceipt,
  type NoticeVersions,
} from "../../lib/familyNotices";

const getCurrent = makeFunctionReference<"query", Record<string, never>, NoticeReceipt>(
  "consentOps:getCurrent",
);
const noticeVersions = makeFunctionReference<"query", Record<string, never>, NoticeVersions>(
  "consentOps:noticeVersions",
);
const acceptNotices = makeFunctionReference<"mutation", NoticeAcceptance, string>(
  "consentOps:acceptCurrentNotices",
);

const notices = [
  [
    "recording",
    "The adult lobby is unrecorded. A chapter can record voices and video after verified guardian consent, both adults’ acceptance for that chapter, and handoff by the nearby adult who confirms the caller. Both adults see when recording is active.",
  ],
  [
    "ai",
    "Only audio from a submitted story turn goes to speech-to-text. StoryTime uses that turn’s text and limited story context to create the next part and an illustration.",
  ],
  [
    "deletion",
    "Authorized family members can watch the private replay. A guardian can withdraw consent, and an authorized adult can request deletion.",
  ],
] as const;
type NoticeKey = (typeof notices)[number][0];

export default function ProtectedGate() {
  const { isLoaded, isSignedIn, userId, sessionId, signOut } = useAuth({
    treatPendingAsSignedOut: true,
  });
  const { isAuthenticated, isLoading, isRefreshing } = useConvexAuth();
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  async function returnToSignIn() {
    if (signingOut) return;
    setSignOutFailed(false);
    setSigningOut(true);
    try {
      if (isSignedIn) await signOut();
      router.replace("/(auth)/onboarding");
    } catch {
      setSignOutFailed(true);
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <Screen>
      <Text variant="title">Review family notices</Text>
      {!isLoaded || (isSignedIn && (isLoading || isRefreshing)) ? (
        <Text accessibilityState={{ busy: true }} accessibilityLiveRegion="polite">
          Checking your adult session…
        </Text>
      ) : !isSignedIn || !isAuthenticated || !userId || !sessionId ? (
        <>
          <Text accessibilityRole="alert">An authenticated adult account is required.</Text>
          {signOutFailed ? (
            <Text accessibilityRole="alert">We couldn’t end your session. Please try again.</Text>
          ) : null}
          <Button loading={signingOut} loadingLabel="Signing out…" onPress={returnToSignIn}>
            Return to sign in
          </Button>
        </>
      ) : (
        <AdultNoticeReview key={JSON.stringify([userId, sessionId])} />
      )}
    </Screen>
  );
}

function AdultNoticeReview() {
  const [attempt, setAttempt] = useState(0);
  return <CurrentNoticeReview key={attempt} onRetry={() => setAttempt((value) => value + 1)} />;
}

function CurrentNoticeReview({ onRetry }: { onRetry: () => void }) {
  const convex = useConvex();
  const [review, setReview] = useState<ReturnType<typeof readNoticeReview>>({ status: "loading" });
  const currentReview = useRef<typeof review>(review);

  useEffect(() => {
    const versions = convex.watchQuery(noticeVersions, {});
    const receipt = convex.watchQuery(getCurrent, {});
    const update = () => {
      const next = readNoticeReview(versions.localQueryResult, receipt.localQueryResult);
      currentReview.current = next;
      setReview(next);
    };
    const stopVersions = versions.onUpdate(update);
    const stopReceipt = receipt.onUpdate(update);
    update();
    return () => {
      stopVersions();
      stopReceipt();
    };
  }, [convex]);

  let statusContent: ReactNode;
  switch (review.status) {
    case "loading":
      statusContent = (
        <Text accessibilityState={{ busy: true }} accessibilityLiveRegion="polite">
          Loading current family notices…
        </Text>
      );
      break;
    case "error":
      statusContent = (
        <>
          <Text accessibilityRole="alert">
            We couldn’t load the family notices for this account.
          </Text>
          <Button onPress={onRetry}>Retry</Button>
        </>
      );
      break;
    case "update_required":
      statusContent = (
        <>
          <Text accessibilityRole="alert">
            Update StoryTime to review the current family notices and continue.
          </Text>
          <VersionDetails versions={review.versions} />
          <Button tone="secondary" onPress={onRetry}>
            Check again
          </Button>
        </>
      );
      break;
    case "review":
    case "received":
      return (
        <NoticeForm
          key={JSON.stringify(review.versions)}
          versions={review.versions}
          received={review.status === "received"}
          isCurrent={() => {
            const latest = currentReview.current;
            return (
              (latest.status === "review" || latest.status === "received") &&
              (review.status !== "received" || latest.status === "received") &&
              latest.versions.noticeVersion === review.versions.noticeVersion &&
              latest.versions.termsVersion === review.versions.termsVersion &&
              latest.versions.privacyPolicyVersion === review.versions.privacyPolicyVersion
            );
          }}
        />
      );
  }

  return (
    <>
      {statusContent}
      <DashboardLink />
    </>
  );
}

function DashboardLink() {
  return (
    <Link href="/(adult)/dashboard" replace asChild>
      <Button tone="secondary">Back to dashboard</Button>
    </Link>
  );
}

function VersionDetails({ versions }: { versions: NoticeVersions }) {
  return (
    <View>
      <Text>Child privacy notice version {versions.noticeVersion}</Text>
      <Text>Terms version {versions.termsVersion}</Text>
      <Text>Privacy policy version {versions.privacyPolicyVersion}</Text>
    </View>
  );
}

function NoticeForm({
  versions,
  received,
  isCurrent,
}: {
  versions: NoticeVersions;
  received: boolean;
  isCurrent: () => boolean;
}) {
  const accept = useMutation(acceptNotices);
  const router = useRouter();
  const submission = useRef<ReturnType<typeof createNoticeSubmission> | null>(null);
  const [checked, setChecked] = useState<Partial<Record<NoticeKey, boolean>>>({});
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const allAccepted = notices.every(([key]) => checked[key]);

  useLayoutEffect(() => {
    const current = createNoticeSubmission();
    submission.current = current;
    return () => {
      current.cancel();
      submission.current = null;
    };
  }, []);

  function openDashboard() {
    if (isCurrent()) router.replace("/(adult)/dashboard");
  }

  async function continueSetup() {
    const current = submission.current;
    if (!current || !allAccepted || saving || received || !isCurrent()) return;
    setSaving(true);
    setFailed(false);
    const result = await current.submit(versions, accept);
    if (result === "ignored" || submission.current !== current) return;
    setSaving(false);
    if (result === "saved") openDashboard();
    else setFailed(true);
  }

  return (
    <>
      <Text>
        StoryTime accounts are for adults. A child joins with a trusted adult. This preview review
        comes before verified parental consent, per-chapter recording acceptance, and handoff.
      </Text>
      <VersionDetails versions={versions} />
      {received && !saving ? (
        <>
          <Text accessibilityLiveRegion="polite">Your review of these versions is saved.</Text>
          <Button onPress={openDashboard}>Continue to dashboard</Button>
        </>
      ) : (
        <>
          {notices.map(([key, copy]) => (
            <NoticeCheckbox
              key={key}
              copy={copy}
              checked={Boolean(checked[key])}
              disabled={saving}
              onPress={() => setChecked((value) => ({ ...value, [key]: !value[key] }))}
            />
          ))}
          {failed ? (
            <Text accessibilityRole="alert">We couldn’t save your review. Please try again.</Text>
          ) : null}
          <Button
            disabled={!allAccepted}
            loading={saving}
            loadingLabel="Saving…"
            onPress={continueSetup}
          >
            {failed ? "Retry saving" : "Accept and continue"}
          </Button>
          <DashboardLink />
        </>
      )}
    </>
  );
}

function NoticeCheckbox({
  copy,
  checked,
  disabled,
  onPress,
}: {
  copy: string;
  checked: boolean;
  disabled: boolean;
  onPress: () => void;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={copy}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      onPress={onPress}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={[styles.notice, focused && styles.focused]}
    >
      <View style={[styles.box, checked && styles.boxChecked]}>
        <NativeText style={styles.tick}>{checked ? "✓" : ""}</NativeText>
      </View>
      <NativeText style={styles.noticeText}>{copy}</NativeText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  notice: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    backgroundColor: "white",
    padding: 14,
    borderRadius: 16,
    borderWidth: 2,
    borderColor: "white",
  },
  focused: { borderColor: "#6d4aff" },
  box: {
    width: 24,
    height: 24,
    borderRadius: 7,
    borderWidth: 2,
    borderColor: "#6d4aff",
    alignItems: "center",
    justifyContent: "center",
  },
  boxChecked: { backgroundColor: "#6d4aff" },
  tick: { color: "white", fontWeight: "900" },
  noticeText: { flex: 1, color: "#3b2c46", fontSize: 16, lineHeight: 22 },
});
