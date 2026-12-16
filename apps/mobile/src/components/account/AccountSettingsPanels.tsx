import { Link } from "expo-router";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  createSettingsScope,
  Device,
  Preference,
  SettingsApi,
  SettingsResult,
} from "../../lib/accountSettings";
import { storageSize } from "../../lib/chapterVault";
import type { FamilyId } from "../../lib/profileSetup";
import { SetupCard, SetupStatus } from "../profile/SetupControls";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";

export type SettingsRequest = <T>(
  read: (api: SettingsApi) => Promise<T>,
  command?: boolean,
) => Promise<SettingsResult<T>>;
type Reading<T> = SettingsResult<T> | { kind: "loading" };

function useSettingsRead<T>(request: SettingsRequest, read: (api: SettingsApi) => Promise<T>) {
  const [state, setState] = useState<Reading<T>>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const refresh = () => {
    setState({ kind: "loading" });
    setAttempt((previous) => previous + 1);
  };

  useEffect(() => {
    let current = true;
    void request(read).then((result) => {
      if (current) setState(result);
    });
    return () => {
      current = false;
    };
  }, [request, read, attempt]);
  return { state, refresh };
}

export function SessionSignOut({
  scope,
  signOut,
}: {
  scope: ReturnType<typeof createSettingsScope>;
  signOut: () => Promise<void>;
}) {
  const [state, setState] = useState<"idle" | "pending" | "error" | "busy" | "done">("idle");
  const running = useRef(false);

  async function submit() {
    if (running.current) return;
    running.current = true;
    setState("pending");
    const result = await scope.run(signOut, true);
    if (result.kind === "inactive") return;
    if (result.kind === "ready") {
      setState("done");
      return;
    }
    running.current = false;
    setState(result.kind === "busy" ? "busy" : "error");
  }

  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Current StoryTime session
      </Text>
      {state === "error" ? (
        <Text accessibilityRole="alert">StoryTime could not sign you out. Try again.</Text>
      ) : null}
      {state === "busy" ? (
        <SetupStatus>A settings change is still pending. Try again in a moment.</SetupStatus>
      ) : null}
      <Button
        tone="secondary"
        loading={state === "pending" || state === "done"}
        loadingLabel="Signing out…"
        onPress={() => void submit()}
      >
        Sign out of this session
      </Button>
    </SetupCard>
  );
}

function ReadStatus({
  kind,
  refresh,
  subject,
}: {
  kind: Exclude<Reading<never>["kind"], "ready">;
  refresh: () => void;
  subject: string;
}) {
  if (kind === "loading") return <SetupStatus>Loading {subject}…</SetupStatus>;
  return (
    <>
      <Text accessibilityRole="alert">
        {kind === "denied"
          ? `This adult session cannot access ${subject}.`
          : `StoryTime could not load ${subject}.`}
      </Text>
      <Button tone="secondary" onPress={refresh}>
        Retry {subject}
      </Button>
    </>
  );
}

function readPreference(api: SettingsApi) {
  return api.notifications();
}

export function NotificationsPanel({ request }: { request: SettingsRequest | null }) {
  return (
    <>
      <SetupCard>
        <Text variant="label" accessibilityRole="header">
          Required notices
        </Text>
        <Text>Consent, privacy, security, recording, and deletion notices are always enabled.</Text>
      </SetupCard>
      <SetupCard>
        <Text variant="label" accessibilityRole="header">
          Optional story reminders
        </Text>
        <Text>This setting records your reminder preference.</Text>
        {request ? (
          <NotificationPreference request={request} />
        ) : (
          <Text>Reminder preferences are unavailable in this build.</Text>
        )}
      </SetupCard>
    </>
  );
}

function NotificationPreference({ request }: { request: SettingsRequest }) {
  const { state, refresh } = useSettingsRead(request, readPreference);
  if (state.kind !== "ready") {
    return <ReadStatus kind={state.kind} refresh={refresh} subject="preferences" />;
  }
  return <PreferenceControl request={request} initial={state.value} refresh={refresh} />;
}

function PreferenceControl({
  request,
  initial,
  refresh,
}: {
  request: SettingsRequest;
  initial: Preference;
  refresh: () => void;
}) {
  const [preference, setPreference] = useState(initial);
  const [status, setStatus] = useState<Reading<never>["kind"] | "idle">("idle");
  const running = useRef(false);

  async function save() {
    if (running.current || status === "stale" || status === "error" || status === "denied") return;
    running.current = true;
    setStatus("loading");
    const result = await request(
      (api) => api.updateNotifications(preference, !preference.storyReminders),
      true,
    );
    running.current = false;
    if (result.kind === "inactive") return;
    if (result.kind === "ready") setPreference(result.value);
    setStatus(result.kind);
  }

  const needsRefresh = status === "error" || status === "denied" || status === "stale";
  return (
    <>
      {!needsRefresh ? (
        <>
          <Text accessibilityLiveRegion="polite">
            Story reminder preference is {preference.storyReminders ? "on" : "off"}.
          </Text>
          <Button
            tone="secondary"
            loading={status === "loading"}
            loadingLabel="Saving preference…"
            onPress={() => void save()}
          >
            Turn story reminders {preference.storyReminders ? "off" : "on"}
          </Button>
        </>
      ) : (
        <>
          <ChangeStatus kind={status} subject="reminder preference" />
          <Button tone="secondary" onPress={refresh}>
            Reload reminder preference
          </Button>
        </>
      )}
      {status === "busy" ? <ChangeStatus kind={status} subject="reminder preference" /> : null}
    </>
  );
}

function ChangeStatus({ kind, subject }: { kind: Reading<never>["kind"]; subject: string }) {
  switch (kind) {
    case "stale":
      return (
        <Text accessibilityRole="alert">The {subject} changed. Reload before trying again.</Text>
      );
    case "denied":
      return <Text accessibilityRole="alert">This adult session cannot change the {subject}.</Text>;
    case "error":
      return (
        <Text accessibilityRole="alert">StoryTime could not confirm the {subject} change.</Text>
      );
    case "busy":
      return <SetupStatus>A settings change is still pending. Try again in a moment.</SetupStatus>;
    default:
      return null;
  }
}

async function readDevices(api: SettingsApi) {
  const device = await api.register();
  return api.devices(null, device.deviceId);
}

export function DevicesPanel({ request }: { request: SettingsRequest }) {
  const { state, refresh } = useSettingsRead(request, readDevices);
  return (
    <SetupCard>
      <Text variant="label" accessibilityRole="header">
        Trusted devices
      </Text>
      <Text>Revoking a device removes its trusted access and can end an active story call.</Text>
      {state.kind === "ready" ? (
        <DeviceList request={request} initial={state.value} refresh={refresh} />
      ) : (
        <ReadStatus kind={state.kind} refresh={refresh} subject="trusted devices" />
      )}
    </SetupCard>
  );
}

const platformName = { ios: "iOS", android: "Android", web: "Web" } as const;
const dateLabel = (timestamp: number) => new Date(timestamp).toLocaleDateString();

function DeviceList({
  request,
  initial,
  refresh,
}: {
  request: SettingsRequest;
  initial: Awaited<ReturnType<typeof readDevices>>;
  refresh: () => void;
}) {
  const [data, setData] = useState(initial);
  const [selected, setSelected] = useState<Device | null>(null);
  const [status, setStatus] = useState<Reading<never>["kind"] | "idle">("idle");
  const [pending, setPending] = useState<"page" | "revoke" | null>(null);
  const [pageError, setPageError] = useState(false);
  const running = useRef(false);

  async function loadMore() {
    if (running.current || data.isDone) return;
    running.current = true;
    setPending("page");
    setPageError(false);
    const result = await request((api) => api.devices(data.continueCursor, data.activeDeviceId));
    running.current = false;
    if (result.kind === "inactive") return;
    setPending(null);
    if (result.kind === "ready") {
      const devices = new Map(data.page.map((device) => [device.deviceId, device]));
      for (const device of result.value.page) {
        if ((devices.get(device.deviceId)?.version ?? 0) <= device.version) {
          devices.set(device.deviceId, device);
        }
      }
      setData({ ...result.value, page: [...devices.values()] });
    } else if (result.kind === "denied") {
      setStatus("denied");
    } else {
      setPageError(true);
    }
  }

  async function revoke(device: Device) {
    if (running.current || selected !== device) return;
    running.current = true;
    setPending("revoke");
    setStatus("idle");
    const result = await request((api) => api.revoke(device), true);
    running.current = false;
    if (result.kind === "inactive") return;
    setPending(null);
    setStatus(result.kind);
    if (result.kind === "busy") return;
    setSelected(null);
    if (result.kind === "ready") {
      setData({
        ...data,
        page: data.page.map((row) => (row.deviceId === device.deviceId ? result.value : row)),
      });
    }
  }

  if (status === "stale" || status === "denied" || status === "error") {
    return (
      <>
        <ChangeStatus kind={status} subject="trusted device" />
        <Button tone="secondary" onPress={refresh}>
          Reload trusted devices
        </Button>
      </>
    );
  }
  const currentRevoked = data.page.some(
    (device) => device.deviceId === data.activeDeviceId && device.status === "revoked",
  );
  if (currentRevoked) {
    return <SetupStatus>This device was revoked. Sign out to end this session.</SetupStatus>;
  }

  return (
    <>
      {status === "ready" ? <SetupStatus>Device revoked.</SetupStatus> : null}
      {status === "busy" ? <ChangeStatus kind={status} subject="trusted device" /> : null}
      {data.page.length === 0 ? <Text>No trusted devices on this page.</Text> : null}
      {data.page.map((device) => {
        const name = `${platformName[device.platform]} device`;
        const current = device.deviceId === data.activeDeviceId;
        return (
          <SetupCard key={device.deviceId}>
            <Text variant="label" accessibilityRole="header">
              {current ? `${name} (this device)` : name}
            </Text>
            <Text>{device.status === "active" ? "Active" : "Revoked"}</Text>
            <Text>Last seen {dateLabel(device.lastSeenAt)}</Text>
            {device.revokedAt !== null ? <Text>Revoked {dateLabel(device.revokedAt)}</Text> : null}
            {device.status === "active" ? (
              <Text>
                {device.hasPushReference
                  ? "Push registration on file"
                  : "No push registration on file"}
              </Text>
            ) : null}
            {selected === device ? (
              <>
                <Text accessibilityLiveRegion="polite">
                  {current ? "Revoke this device?" : `Revoke this ${name}?`}
                </Text>
                <Button
                  tone="danger"
                  loading={pending === "revoke"}
                  loadingLabel="Revoking device…"
                  onPress={() => void revoke(device)}
                >
                  Confirm revocation
                </Button>
                <Button
                  tone="secondary"
                  disabled={Boolean(pending)}
                  onPress={() => setSelected(null)}
                >
                  Cancel
                </Button>
              </>
            ) : device.status === "active" ? (
              <Button
                tone="secondary"
                disabled={selected !== null || Boolean(pending)}
                accessibilityLabel={`Revoke ${current ? "this device" : `${name}, last seen ${dateLabel(device.lastSeenAt)}`}`}
                onPress={() => setSelected(device)}
              >
                Revoke device
              </Button>
            ) : null}
          </SetupCard>
        );
      })}
      {pageError ? (
        <Text accessibilityRole="alert">Could not load more trusted devices.</Text>
      ) : null}
      {!data.isDone ? (
        <Button
          tone="secondary"
          disabled={selected !== null}
          loading={pending === "page"}
          loadingLabel="Loading more devices…"
          onPress={() => void loadMore()}
        >
          {pageError ? "Retry loading devices" : "Load more devices"}
        </Button>
      ) : null}
      <Button tone="secondary" disabled={selected !== null || Boolean(pending)} onPress={refresh}>
        Refresh trusted devices
      </Button>
    </>
  );
}

const readFamilies = (api: SettingsApi) => api.families();

export function FamilyLimitsPanel({ request }: { request: SettingsRequest }) {
  const { state, refresh } = useSettingsRead(request, readFamilies);
  const [selected, setSelected] = useState<FamilyId | null>(null);
  if (state.kind !== "ready")
    return <ReadStatus kind={state.kind} refresh={refresh} subject="families" />;
  const family = state.value.find(({ _id }) => _id === selected);
  if (family) {
    return (
      <>
        <Button tone="secondary" onPress={() => setSelected(null)}>
          Back to your families
        </Button>
        <FamilyLimits key={family._id} familyId={family._id} request={request} />
      </>
    );
  }
  return (
    <SetupCard>
      <Text>Credits and storage are available to family owners.</Text>
      {state.value.length === 0 ? <Text>You don’t own an active family.</Text> : null}
      {state.value.map(({ _id }, index) => (
        <Button key={_id} tone="secondary" onPress={() => setSelected(_id)}>
          Family {index + 1}
        </Button>
      ))}
      <Button tone="secondary" onPress={refresh}>
        Refresh families
      </Button>
    </SetupCard>
  );
}

function FamilyLimits({ familyId, request }: { familyId: FamilyId; request: SettingsRequest }) {
  const readCredits = useCallback((api: SettingsApi) => api.credits(familyId), [familyId]);
  const readStorage = useCallback((api: SettingsApi) => api.storage(familyId), [familyId]);
  const credits = useSettingsRead(request, readCredits);
  const storage = useSettingsRead(request, readStorage);
  const plan = credits.state.kind === "ready" ? credits.state.value : null;
  const usage = storage.state.kind === "ready" ? storage.state.value : null;
  let storageDetails: ReactNode = <Text>Verified storage usage is unavailable.</Text>;
  if (usage && usage.usedBytes !== null && usage.calculatedAt !== null) {
    storageDetails = (
      <>
        <Text>{storageSize(usage.usedBytes)} used</Text>
        <Text>
          {usage.limitBytes === null || usage.limitBytes === 0
            ? "Storage limit unavailable"
            : `${storageSize(usage.limitBytes)} storage limit`}
        </Text>
        <Text>Measured {dateLabel(usage.calculatedAt)}</Text>
      </>
    );
  }

  return (
    <>
      <SetupCard>
        <Text variant="label" accessibilityRole="header">
          Chapter credits
        </Text>
        {credits.state.kind === "ready" ? (
          <>
            {plan ? (
              <>
                <Text>{plan.source === "beta" ? "Beta plan" : "Existing plan"}</Text>
                <Text>{plan.available} available</Text>
                {plan.expiresAt !== null ? <Text>Expires {dateLabel(plan.expiresAt)}</Text> : null}
              </>
            ) : (
              <Text>No active chapter plan is available.</Text>
            )}
            <Button tone="secondary" onPress={credits.refresh}>
              Refresh credits
            </Button>
          </>
        ) : (
          <ReadStatus
            kind={credits.state.kind}
            refresh={credits.refresh}
            subject="chapter credits"
          />
        )}
      </SetupCard>
      <SetupCard>
        <Text variant="label" accessibilityRole="header">
          Family storage
        </Text>
        {storage.state.kind === "ready" ? (
          <>
            {storageDetails}
            <Button tone="secondary" onPress={storage.refresh}>
              Refresh storage
            </Button>
            <Link href="/(adult)/storage" asChild>
              <Button tone="secondary">Open Vault storage</Button>
            </Link>
          </>
        ) : (
          <ReadStatus
            kind={storage.state.kind}
            refresh={storage.refresh}
            subject="family storage"
          />
        )}
      </SetupCard>
    </>
  );
}
