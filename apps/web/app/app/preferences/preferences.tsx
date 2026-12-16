"use client";

import { UserProfile, useAuth, useClerk } from "@clerk/nextjs";
import { vaultStorageState } from "@storytime/validators/src/chapterVault";
import Link from "next/link";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { CallDevice } from "../calls/model";
import { sameSession } from "../calls/model";
import { handoffEvent, handoffGeneration, handoffKey, pendingHandoff } from "../child-mode/pending";
import {
  AccountDeletionNotice,
  AccountDeletionPanel,
  AccountQuarantineContext,
  SessionSignOut,
} from "./account-deletion-panel";
import {
  readFamilyLimits,
  readPreferenceDevices,
  readPreferenceNotifications,
  readPreferences,
  revokePreferenceDevice,
  updatePreferenceNotifications,
} from "./actions";
import {
  settingsRequest,
  type DevicePage,
  type Failure,
  type Notifications,
  type OwnedFamily,
  type ReadState,
} from "./model";

export { SignOutControl } from "./account-deletion-panel";

const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const dateTime = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const count = new Intl.NumberFormat("en");
const platformLabel = { web: "Web browser", ios: "iOS device", android: "Android device" };
const failureMessage: Record<Failure, string> = {
  account_changed: "Your adult session changed. Reload Preferences to continue.",
  locked: "Preferences are locked while a child is using this session.",
  denied: "The current adult session doesn’t have access.",
  stale: "The saved version changed. Review the refreshed settings before trying again.",
  unsupported: "This feature is unavailable in this environment.",
  unavailable: "StoryTime couldn’t load this information. Try again.",
};

type IsCurrent = () => boolean;
type GuardedProps = { sessionId: string; isCurrent: IsCurrent };
type Overview = Awaited<ReturnType<typeof readPreferences>>;
type FamilyLimits = Awaited<ReturnType<typeof readFamilyLimits>>;

function handoffSnapshot(sessionId: string) {
  return pendingHandoff(sessionId) ? "pending" : (handoffGeneration(sessionId) ?? "");
}

type PreferencesProps = { sessionId: string; privacyExportAvailable: boolean };

export function Preferences({ sessionId, privacyExportAvailable }: PreferencesProps) {
  const { isLoaded, sessionId: current } = useAuth();
  const subscribe = useCallback(
    (notify: () => void) => {
      function onStorage(event: StorageEvent) {
        if (event.key === null || event.key === handoffKey(sessionId)) notify();
      }
      window.addEventListener("storage", onStorage);
      window.addEventListener(handoffEvent, notify);
      return () => {
        window.removeEventListener("storage", onStorage);
        window.removeEventListener(handoffEvent, notify);
      };
    },
    [sessionId],
  );
  const handoff = useSyncExternalStore(
    subscribe,
    () => handoffSnapshot(sessionId),
    () => "",
  );

  if (!isLoaded) return <p role="status">Checking your adult account…</p>;
  if (!sameSession(sessionId, current)) {
    return (
      <div className="preferences-page">
        <p role="alert">{failureMessage.account_changed}</p>
        <a href="/app/preferences">Reload Preferences</a>
      </div>
    );
  }
  if (handoff === "pending") return null;
  return (
    <AccountPreferences
      key={`${sessionId}:${handoff}`}
      sessionId={sessionId}
      handoff={handoff}
      privacyExportAvailable={privacyExportAvailable}
    />
  );
}

function useSettingsRequest(isCurrent: IsCurrent) {
  const [busy, setBusy] = useState(false);
  const run = useMemo(() => settingsRequest(isCurrent), [isCurrent]);
  return { busy, run, setBusy };
}

function AccountPreferences({
  sessionId,
  handoff,
  privacyExportAvailable,
}: PreferencesProps & { handoff: string }) {
  const clerk = useClerk();
  const page = useRef<HTMLElement>(null);
  const isCurrent = useCallback(
    () =>
      page.current?.isConnected === true &&
      sameSession(sessionId, clerk.session?.id) &&
      handoffSnapshot(sessionId) === handoff,
    [clerk, handoff, sessionId],
  );
  const [overview, setOverview] = useState<Overview | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [accountQuarantined, setAccountQuarantined] = useState(false);
  const [removalUncertain, setRemovalUncertain] = useState(false);
  const showQuarantine = useContext(AccountQuarantineContext);
  const { busy, run, setBusy } = useSettingsRequest(isCurrent);
  const refresh = useCallback(
    () => run(() => readPreferences(sessionId), setOverview, setBusy),
    [run, sessionId, setBusy],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const signOutControl = <SessionSignOut sessionId={sessionId} isCurrent={isCurrent} />;

  if (accountQuarantined) {
    return (
      <main className="preferences-page" ref={page} aria-labelledby="preferences-title">
        <header className="preferences-hero">
          <h1 id="preferences-title">Preferences</h1>
        </header>
        <div className="preferences-grid">
          <AccountDeletionNotice>{signOutControl}</AccountDeletionNotice>
        </div>
      </main>
    );
  }

  return (
    <main className="preferences-page" ref={page} aria-labelledby="preferences-title">
      <header className="preferences-hero">
        {!removalUncertain && (
          <Link href="/app" prefetch={false}>
            ← Adult workspace
          </Link>
        )}
        <h1 id="preferences-title">Preferences</h1>
        {!removalUncertain && <p>Manage your adult account, trusted devices and family limits.</p>}
      </header>
      <div className="preferences-grid">
        {!removalUncertain && (
          <>
            <section className="preferences-card" aria-labelledby="preferences-account">
              <h2 id="preferences-account">Profile and security</h2>
              <button
                type="button"
                aria-expanded={profileOpen}
                aria-controls="preferences-profile"
                onClick={() => {
                  if (isCurrent()) setProfileOpen(!profileOpen);
                }}
              >
                {profileOpen ? "Close profile and security" : "Manage profile and security"}
              </button>
              <div id="preferences-profile" hidden={!profileOpen}>
                {profileOpen && <UserProfile routing="hash" />}
              </div>
              {signOutControl}
            </section>
            <section className="preferences-card" aria-labelledby="preferences-privacy">
              <h2 id="preferences-privacy">Privacy</h2>
              <nav aria-label="Privacy and family controls">
                <ul>
                  <li>
                    <Link href="/app/family" prefetch={false}>
                      Family privacy and data requests
                    </Link>
                  </li>
                  <li>
                    <Link href="/child-privacy" prefetch={false}>
                      Child privacy notice
                    </Link>
                  </li>
                  <li>
                    <Link href="/privacy" prefetch={false}>
                      StoryTime privacy notice
                    </Link>
                  </li>
                </ul>
              </nav>
              {!privacyExportAvailable && (
                <p>Online privacy exports are unavailable in this environment.</p>
              )}
            </section>
            {overview?.ok ? (
              <>
                <Devices
                  initial={overview.value.devices}
                  sessionId={sessionId}
                  isCurrent={isCurrent}
                />
                <NotificationSettings
                  initial={overview.value.notifications}
                  sessionId={sessionId}
                  isCurrent={isCurrent}
                />
                <FamilyUsage
                  families={overview.value.families}
                  sessionId={sessionId}
                  isCurrent={isCurrent}
                  refresh={refresh}
                />
              </>
            ) : (
              <section className="preferences-card preferences-wide" aria-label="Account status">
                {busy || !overview ? (
                  <p role="status">Loading account settings…</p>
                ) : (
                  <ReadFailure reason={overview.reason} retry={refresh} />
                )}
                <RequiredNotices />
              </section>
            )}
          </>
        )}
        <AccountDeletionPanel
          sessionId={sessionId}
          isCurrent={isCurrent}
          onQuarantined={showQuarantine ?? (() => setAccountQuarantined(true))}
          onUncertain={() => setRemovalUncertain(true)}
        />
      </div>
    </main>
  );
}

function ReadFailure({
  reason,
  retry,
  message,
}: {
  reason: Failure;
  retry?: () => void;
  message?: string;
}) {
  return (
    <>
      <p role="alert">{message ?? failureMessage[reason]}</p>
      {retry && reason !== "unsupported" && reason !== "locked" && (
        <button type="button" onClick={retry}>
          Try again
        </button>
      )}
    </>
  );
}

function Devices({
  sessionId,
  isCurrent,
  initial,
}: GuardedProps & { initial: ReadState<DevicePage> }) {
  const [page, setPage] = useState(initial);
  const [candidate, setCandidate] = useState<CallDevice | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { run, busy, setBusy } = useSettingsRequest(isCurrent);

  useEffect(() => {
    if (candidate) confirm.current?.focus();
  }, [candidate]);

  function refresh(cursor: string | null = null) {
    return run(
      () => readPreferenceDevices(sessionId, cursor),
      (result) => {
        if (result.ok && cursor) {
          setPage((previous) => {
            if (!previous?.ok || previous.value.continueCursor !== cursor) return previous;
            const devices = new Map(previous.value.page.map((device) => [device.deviceId, device]));
            for (const device of result.value.page) devices.set(device.deviceId, device);
            return { ok: true, value: { ...result.value, page: [...devices.values()] } };
          });
          setNotice(null);
        } else if (cursor && !result.ok && result.reason === "unavailable") {
          setNotice({
            text: "StoryTime couldn’t load more devices. Try Load more again.",
            error: true,
          });
        } else {
          setPage(result);
          setNotice(null);
        }
      },
      setBusy,
    );
  }

  function revoke(device: CallDevice) {
    void run(
      async () => {
        const response = await revokePreferenceDevice(sessionId, {
          deviceId: device.deviceId,
          expectedVersion: device.version,
        });
        const refreshed =
          !response.ok && response.reason === "stale" && isCurrent()
            ? await readPreferenceDevices(sessionId, null).catch(() => null)
            : null;
        return { ok: true, value: { response, refreshed } };
      },
      (result) => {
        const response = result.ok ? result.value.response : result;
        if (response.ok) {
          setPage((previous) =>
            previous?.ok
              ? {
                  ok: true,
                  value: {
                    ...previous.value,
                    page: previous.value.page.map((row) =>
                      row.deviceId === device.deviceId ? response.value : row,
                    ),
                  },
                }
              : previous,
          );
          setNotice({ text: "Device revoked.", error: false });
        } else {
          const refreshed = result.ok ? result.value.refreshed : null;
          if (response.reason !== "unavailable") setPage(refreshed ?? response);
          setNotice({
            text:
              response.reason === "unavailable"
                ? "StoryTime couldn’t confirm the revocation. Try again or refresh the device list."
                : failureMessage[response.reason],
            error: true,
          });
          if (response.reason === "unavailable") return;
        }
        setCandidate(null);
        heading.current?.focus();
      },
      setBusy,
    );
  }

  return (
    <section className="preferences-card preferences-wide" aria-labelledby="preferences-devices">
      <h2 id="preferences-devices" ref={heading} tabIndex={-1}>
        Trusted devices
      </h2>
      {notice && <p role={notice.error ? "alert" : "status"}>{notice.text}</p>}
      {busy && <p role="status">{candidate ? "Revoking device…" : "Loading devices…"}</p>}
      {!busy && !page && <p role="status">Loading devices…</p>}
      {!busy && page && !page.ok && (
        <ReadFailure
          reason={page.reason}
          retry={() => void refresh()}
          message={
            page.reason === "denied"
              ? "An active trusted browser is needed to view devices. Open Calls to check this browser’s status."
              : undefined
          }
        />
      )}
      {!busy && page && !page.ok && page.reason === "denied" && (
        <Link prefetch={false} href="/app/calls">
          Open Calls
        </Link>
      )}
      {page?.ok && (
        <>
          {page.value.page.length === 0 ? (
            <p role="status">No trusted devices to display.</p>
          ) : (
            <ul className="preferences-devices">
              {page.value.page.map((device) => (
                <li key={device.deviceId}>
                  <div>
                    <strong>{platformLabel[device.platform]}</strong>
                    <p>
                      {device.status === "active" ? "Active" : "Revoked"} · Last seen{" "}
                      {formatDate(device.lastSeenAt, dateTime)} UTC
                    </p>
                    <p>Push registration {device.hasPushReference ? "on file" : "absent"}</p>
                  </div>
                  {device.status === "active" && (
                    <button
                      type="button"
                      disabled={busy || candidate !== null}
                      aria-label={`Revoke ${platformLabel[device.platform]}, last seen ${formatDate(device.lastSeenAt, dateTime)} UTC`}
                      onClick={() => {
                        setNotice(null);
                        setCandidate(device);
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {!candidate && (
            <div className="preferences-actions">
              {!page.value.isDone && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void refresh(page.value.continueCursor)}
                >
                  Load more devices
                </button>
              )}
              <button type="button" disabled={busy} onClick={() => void refresh()}>
                Refresh devices
              </button>
            </div>
          )}
        </>
      )}
      {candidate && (
        <fieldset className="preferences-confirm">
          <legend>Revoke this {platformLabel[candidate.platform].toLowerCase()}?</legend>
          <p>This removes trusted access and may end active story calls on the device.</p>
          <div className="preferences-actions">
            <button ref={confirm} type="button" disabled={busy} onClick={() => revoke(candidate)}>
              Confirm revocation
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setNotice(null);
                setCandidate(null);
                heading.current?.focus();
              }}
            >
              Cancel
            </button>
          </div>
        </fieldset>
      )}
    </section>
  );
}

function NotificationSettings({
  sessionId,
  isCurrent,
  initial,
}: GuardedProps & { initial: ReadState<Notifications> }) {
  const [settings, setSettings] = useState(initial);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const { run, busy, setBusy } = useSettingsRequest(isCurrent);

  function save(saved: Notifications) {
    setNotice(null);
    void run(
      async () => {
        const response = await updatePreferenceNotifications(sessionId, {
          version: saved.version,
          storyReminders: !saved.storyReminders,
        });
        const refreshed =
          !response.ok && response.reason === "stale" && isCurrent()
            ? await readPreferenceNotifications(sessionId).catch(() => null)
            : null;
        return { ok: true, value: { response, refreshed } };
      },
      (result) => {
        const response = result.ok ? result.value.response : result;
        if (response.ok) {
          setSettings(response);
          setNotice({ text: "Story reminder preference saved.", error: false });
        } else {
          const refreshed = result.ok ? result.value.refreshed : null;
          if (response.reason !== "unavailable") setSettings(refreshed ?? response);
          setNotice({
            text:
              response.reason === "unavailable"
                ? "StoryTime couldn’t confirm the save. Try again."
                : failureMessage[response.reason],
            error: true,
          });
        }
      },
      setBusy,
    );
  }

  return (
    <section className="preferences-card" aria-labelledby="preferences-notifications">
      <h2 id="preferences-notifications">Notifications</h2>
      <h3>Optional story reminders</h3>
      <p id="preferences-reminder-help">
        StoryTime saves your preference here. Browser push delivery is unavailable.
      </p>
      {settings?.ok && (
        <label className="preferences-toggle">
          <input
            type="checkbox"
            checked={settings.value.storyReminders}
            disabled={busy}
            aria-describedby="preferences-reminder-help"
            onChange={() => save(settings.value)}
          />
          Enable story reminders
        </label>
      )}
      {busy && <p role="status">Checking story reminder settings…</p>}
      {!busy && settings && !settings.ok && (
        <ReadFailure
          reason={settings.reason}
          retry={() => {
            setNotice(null);
            void run(() => readPreferenceNotifications(sessionId), setSettings, setBusy);
          }}
        />
      )}
      {notice && <p role={notice.error ? "alert" : "status"}>{notice.text}</p>}
      <RequiredNotices />
    </section>
  );
}

function RequiredNotices() {
  return (
    <>
      <h3>Required notices</h3>
      <p>Consent, privacy, security, recording and deletion notices are always enabled.</p>
    </>
  );
}

function formatDate(value: number, formatter = date) {
  return value <= 8.64e15 ? formatter.format(value) : "Unavailable";
}

function FamilyUsage({
  sessionId,
  isCurrent,
  families,
  refresh,
}: GuardedProps & {
  families: ReadState<OwnedFamily[]>;
  refresh: () => void;
}) {
  const [selected, setSelected] = useState<string>();
  const ordered = useMemo(
    () =>
      families?.ok
        ? [...families.value].sort(
            (a, b) => a.createdAt - b.createdAt || a._id.localeCompare(b._id),
          )
        : [],
    [families],
  );
  const familyId = ordered.find((family) => family._id === selected)?._id ?? ordered[0]?._id;
  return (
    <section className="preferences-card" aria-labelledby="preferences-limits">
      <h2 id="preferences-limits">Family limits</h2>
      {families && !families.ok && <ReadFailure reason={families.reason} retry={refresh} />}
      {families?.ok && !familyId && (
        <p role="status">Credits and storage are available to family owners.</p>
      )}
      {ordered.length > 1 && (
        <label className="preferences-family">
          Family
          <select value={familyId} onChange={(event) => setSelected(event.currentTarget.value)}>
            {ordered.map((family, index) => (
              <option key={family._id} value={family._id}>
                Family {index + 1}, created {formatDate(family.createdAt)}
              </option>
            ))}
          </select>
        </label>
      )}
      {familyId && (
        <FamilyDetails
          key={familyId}
          familyId={familyId}
          sessionId={sessionId}
          isCurrent={isCurrent}
        />
      )}
    </section>
  );
}

function FamilyDetails({ sessionId, familyId, isCurrent }: GuardedProps & { familyId: string }) {
  const panel = useRef<HTMLDivElement>(null);
  const isSelected = useCallback(
    () => panel.current?.isConnected === true && isCurrent(),
    [isCurrent],
  );
  const [details, setDetails] = useState<FamilyLimits | null>(null);
  const { run, busy, setBusy } = useSettingsRequest(isSelected);
  const refresh = useCallback(
    () => run(() => readFamilyLimits(sessionId, familyId), setDetails, setBusy),
    [familyId, run, sessionId, setBusy],
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <div ref={panel}>
      {busy || !details ? (
        <p role="status">Loading family limits…</p>
      ) : details.ok ? (
        <>
          <h3>Chapter credits</h3>
          <LimitValue value={details.value.credits}>
            {(credits) =>
              credits ? (
                <>
                  <p>
                    {count.format(credits.available)}{" "}
                    {credits.available === 1 ? "chapter credit" : "chapter credits"} available ·{" "}
                    {credits.source === "beta" ? "Beta grant" : "Legacy plan"}
                  </p>
                  {credits.expiresAt !== null && (
                    <p>Expires {formatDate(credits.expiresAt, dateTime)} UTC</p>
                  )}
                </>
              ) : (
                <p>Chapter credits are unavailable. There is no active chapter plan.</p>
              )
            }
          </LimitValue>
          <h3>Private replay storage</h3>
          <LimitValue value={details.value.storage}>
            {(storage) => {
              const state = vaultStorageState(storage);
              if (
                state === "unavailable" ||
                storage.usedBytes === null ||
                storage.limitBytes === null
              ) {
                return <p>Storage usage or limit is unavailable.</p>;
              }
              return (
                <>
                  <p>
                    {count.format(storage.usedBytes)} of {count.format(storage.limitBytes)} bytes
                    used.
                  </p>
                  {state === "warning" && <p>Family storage is nearly full.</p>}
                  {state === "full" && <p>Family storage is full.</p>}
                </>
              );
            }}
          </LimitValue>
          <button type="button" onClick={() => void refresh()}>
            Refresh family limits
          </button>
        </>
      ) : (
        <ReadFailure reason={details.reason} retry={refresh} />
      )}
    </div>
  );
}

function LimitValue<T>({
  value,
  children,
}: {
  value: Exclude<ReadState<T>, null>;
  children: (value: T) => ReactNode;
}) {
  return value.ok ? children(value.value) : <ReadFailure reason={value.reason} />;
}
