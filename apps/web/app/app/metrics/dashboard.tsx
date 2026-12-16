"use client";

import { useAuth } from "@clerk/nextjs";
import type {
  CompositionUsage,
  DeliveryUsage,
  EgressUsage,
  ParticipantUsage,
  TurnUsageSummary,
  UsageEconomicsPage,
} from "@storytime/validators";
import {
  Component,
  createRef,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { handoffEvent, handoffGeneration, handoffKey, pendingHandoff } from "../child-mode/pending";
import {
  readMetricsFamilies,
  readMetricsPage,
  type FamilyResult,
  type PageResult,
} from "./actions";

const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const numberFormat = new Intl.NumberFormat("en");
const cpuSecondsFormat = new Intl.NumberFormat("en", { maximumFractionDigits: 6 });
const stageLabels: Record<TurnUsageSummary["stages"][number]["stage"], string> = {
  stt: "Transcription",
  transcript_safety: "Transcript safety",
  story: "Story generation",
  story_safety: "Story safety",
  image: "Image generation",
  image_safety: "Image safety",
};
const lockedNotice = "Chapter activity is locked during child mode.";
type Families = Extract<FamilyResult, { kind: "families" }>;
type ReadResult = FamilyResult | PageResult;
type FocusProps = { children: ReactNode };
const focusTarget = "[data-metrics-focus]";

class MetricsFocus extends Component<FocusProps> {
  private readonly region = createRef<HTMLDivElement>();

  getSnapshotBeforeUpdate() {
    // Check before React removes or disables the focused control.
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !this.region.current?.contains(active)) return null;
    return { element: active, wasTarget: active.matches(focusTarget) };
  }

  componentDidUpdate(
    _previousProps: FocusProps,
    _previousState: unknown,
    previous: ReturnType<MetricsFocus["getSnapshotBeforeUpdate"]>,
  ) {
    if (!previous) return;
    const { element, wasTarget } = previous;
    const lostTarget = wasTarget && !element.matches(focusTarget);
    if (element.isConnected && !element.matches(":disabled") && !lostTarget) return;
    const active = document.activeElement;
    if (active !== document.body && active !== element) return;
    this.region.current?.querySelector<HTMLElement>(focusTarget)?.focus();
  }

  render() {
    return (
      <div className="metrics-focus" ref={this.region}>
        {this.props.children}
      </div>
    );
  }
}

function chapterDate(timestamp: number) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "Date unavailable";
  return <time dateTime={date.toISOString()}>{dateFormat.format(date)}</time>;
}

function familyDate(timestamp: number) {
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? " · Created " + dateFormat.format(date) : "";
}

function useMetricsRead<T extends ReadResult>(read: () => Promise<T>) {
  const [attempt, setAttempt] = useState(0);
  const [response, setResponse] = useState<{
    read: () => Promise<T>;
    attempt: number;
    result: T | { kind: "unavailable" };
  }>();
  useEffect(() => {
    let current = true;
    void read()
      .catch(() => ({ kind: "unavailable" as const }))
      .then((result) => {
        if (current) setResponse({ read, attempt, result });
      });
    return () => {
      current = false;
    };
  }, [read, attempt]);
  return {
    result: response?.read === read && response.attempt === attempt ? response.result : undefined,
    retry: () => setAttempt((value) => value + 1),
  };
}

export function MetricsDashboard({ sessionId }: { sessionId: string }) {
  const { isLoaded, sessionId: currentSession } = useAuth();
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
  const snapshot = useCallback(
    () => (pendingHandoff(sessionId) ? "pending" : (handoffGeneration(sessionId) ?? "")),
    [sessionId],
  );
  const handoff = useSyncExternalStore(subscribe, snapshot, () => "");

  let content;
  if (!isLoaded) {
    content = <Notice>Checking your adult session…</Notice>;
  } else if (currentSession !== sessionId) {
    content = (
      <div className="metrics-card metrics-notice">
        <p role="alert" tabIndex={-1} data-metrics-focus>
          Your adult session changed.
        </p>
        <a href="/app/metrics">Reload chapter activity</a>
      </div>
    );
  } else if (handoff === "pending") {
    content = <Notice error>{lockedNotice}</Notice>;
  } else {
    content = <FamilyOverview key={JSON.stringify([sessionId, handoff])} sessionId={sessionId} />;
  }
  return <MetricsFocus>{content}</MetricsFocus>;
}

function FamilyOverview({ sessionId }: { sessionId: string }) {
  const read = useCallback(() => readMetricsFamilies(sessionId), [sessionId]);
  const { result, retry } = useMetricsRead(read);
  const [locked, setLocked] = useState(false);
  const lock = useCallback(() => setLocked(true), []);
  let content;
  if (locked || result?.kind === "locked") {
    content = <Notice error>{lockedNotice}</Notice>;
  } else if (!result) {
    content = <Notice>Loading families…</Notice>;
  } else if (result.kind === "denied") {
    content = (
      <Notice error>Family owners can review chapter activity for their own families.</Notice>
    );
  } else if (result.kind === "unavailable") {
    content = (
      <Notice error retry={retry} retryLabel="Retry family list">
        StoryTime couldn’t load your families.
      </Notice>
    );
  } else if (!result.selectedFamilyId) {
    content = <Notice>No active family spaces to show.</Notice>;
  } else {
    content = <FamilyPicker sessionId={sessionId} overview={result} onLocked={lock} />;
  }
  return <MetricsFocus>{content}</MetricsFocus>;
}

function FamilyPicker({
  sessionId,
  overview,
  onLocked,
}: {
  sessionId: string;
  overview: Families;
  onLocked: () => void;
}) {
  const [selected, setSelected] = useState(() =>
    overview.families.findIndex((family) => family._id === overview.selectedFamilyId),
  );
  const family = overview.families[selected];
  if (!family) return <Notice error>That family is unavailable.</Notice>;

  return (
    <div className="metrics-body">
      <div className="metrics-card metrics-scope">
        <label>
          Family
          <select
            data-metrics-focus
            value={selected}
            onChange={(event) => setSelected(Number(event.target.value))}
          >
            {overview.families.map((option, index) => (
              <option value={index} key={option._id}>
                {"Family " + (index + 1) + familyDate(option.createdAt)}
              </option>
            ))}
          </select>
        </label>
        <p>
          <strong>Synthetic fixture</strong>
          Measured from synthetic chapter activity. Rates and billing figures are unavailable.
        </p>
      </div>
      <FamilyPages
        key={family._id}
        sessionId={sessionId}
        familyId={family._id}
        onLocked={onLocked}
      />
    </div>
  );
}

function FamilyPages({
  sessionId,
  familyId,
  onLocked,
}: {
  sessionId: string;
  familyId: string;
  onLocked: () => void;
}) {
  const [history, setHistory] = useState<(string | null)[]>([null]);
  const cursor = history.at(-1) ?? null;
  const read = useCallback(
    () => readMetricsPage(sessionId, familyId, cursor),
    [sessionId, familyId, cursor],
  );
  const { result, retry } = useMetricsRead(read);
  const locked = result?.kind === "locked";
  useLayoutEffect(() => {
    if (locked) onLocked();
  }, [locked, onLocked]);

  const page = result?.kind === "page" ? result.page : undefined;
  const nextCursor = page?.nextCursor ?? null;
  const canAdvance = nextCursor !== null && !history.includes(nextCursor);
  return (
    <MetricsFocus>
      {/* Keep the loading focus target until the overview commits the locked notice before paint. */}
      {!result || locked ? <Notice>Loading chapter activity…</Notice> : null}
      {result?.kind === "unavailable" ? (
        <Notice error retry={retry} retryLabel="Retry chapter activity">
          StoryTime couldn’t load chapter activity.
        </Notice>
      ) : null}
      {result?.kind === "denied" ? (
        <div className="metrics-card metrics-notice">
          <p role="alert" tabIndex={-1} data-metrics-focus>
            Family owners need a registered browser to review chapter activity.
          </p>
          <a href="/app/calls">Check browser registration</a>
        </div>
      ) : null}
      {page ? (
        page.chapters.length ? (
          <ActivityPage page={page} />
        ) : (
          <Notice>
            {history.length > 1 || page.nextCursor
              ? "No chapters on this page."
              : "No chapters to show."}
          </Notice>
        )
      ) : null}
      <nav className="metrics-pagination" aria-label="Chapter activity pages">
        <button
          type="button"
          disabled={history.length === 1}
          onClick={() => setHistory((current) => current.slice(0, -1))}
        >
          Previous page
        </button>
        <span aria-live="polite">Page {history.length}</span>
        <button
          type="button"
          disabled={!canAdvance}
          onClick={() => {
            if (canAdvance) setHistory((current) => [...current, nextCursor]);
          }}
        >
          Next page
        </button>
      </nav>
    </MetricsFocus>
  );
}

function Notice({
  children,
  error,
  retry,
  retryLabel,
}: {
  children: string;
  error?: boolean;
  retry?: () => void;
  retryLabel?: string;
}) {
  return (
    <div className="metrics-card metrics-notice">
      <p
        role={error ? "alert" : "status"}
        tabIndex={retry ? undefined : -1}
        data-metrics-focus={retry ? undefined : true}
      >
        {children}
      </p>
      {retry ? (
        <button type="button" onClick={retry} data-metrics-focus>
          {retryLabel}
        </button>
      ) : null}
    </div>
  );
}

type UsageCounts = Pick<
  TurnUsageSummary,
  "attempts" | "failedAttempts" | "retries" | "unmeasuredAttempts"
>;

function UsageCounts({ counts }: { counts: UsageCounts }) {
  return (
    <dl className="metrics-counts">
      <div>
        <dt>Attempts</dt>
        <dd>{numberFormat.format(counts.attempts)}</dd>
      </div>
      <div>
        <dt>Failed attempts</dt>
        <dd>{numberFormat.format(counts.failedAttempts)}</dd>
      </div>
      <div>
        <dt>Retries</dt>
        <dd>{numberFormat.format(counts.retries)}</dd>
      </div>
      <div>
        <dt>Unmeasured attempts</dt>
        <dd>{numberFormat.format(counts.unmeasuredAttempts)}</dd>
      </div>
    </dl>
  );
}

function sumUsage(chapters: UsageEconomicsPage["chapters"]) {
  const counts: UsageCounts = { attempts: 0, failedAttempts: 0, retries: 0, unmeasuredAttempts: 0 };
  const stages = new Map<string, TurnUsageSummary["stages"][number]>();
  for (const { summary } of chapters) {
    counts.attempts += summary.attempts;
    counts.failedAttempts += summary.failedAttempts;
    counts.retries += summary.retries;
    counts.unmeasuredAttempts += summary.unmeasuredAttempts;
    for (const stage of summary.stages) {
      const key = stage.stage + "/" + stage.unit;
      const total = stages.get(key);
      if (total) {
        total.units += stage.units;
        total.failed += stage.failed;
        total.blocked += stage.blocked;
      } else {
        stages.set(key, { ...stage });
      }
    }
  }
  return { counts, stages: [...stages.values()] };
}

function StageTable({ stages, label }: { stages: TurnUsageSummary["stages"]; label: string }) {
  if (!stages.length) return <p>No measured stages.</p>;
  return (
    <div className="metrics-table-scroll" role="region" aria-label={label} tabIndex={0}>
      <table aria-label={label}>
        <thead>
          <tr>
            <th scope="col">Stage</th>
            <th scope="col">Measured usage</th>
            <th scope="col">Failed</th>
            <th scope="col">Blocked</th>
          </tr>
        </thead>
        <tbody>
          {stages.map(({ stage, unit, units, failed, blocked }) => (
            <tr key={stage + "/" + unit}>
              <th scope="row">{stageLabels[stage]}</th>
              <td>
                {numberFormat.format(units)}{" "}
                {unit === "audio_ms" ? "ms" : units === 1 ? "request" : "requests"}
              </td>
              <td>{numberFormat.format(failed)}</td>
              <td>{numberFormat.format(blocked)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DeliveryObservations({ usage }: { usage: DeliveryUsage | undefined }) {
  const id = useId();
  if (!usage) return <p>Replay and notification counts are unavailable.</p>;

  const replay = [
    { label: "Video", bytes: usage.videoBytes },
    { label: "Captions", bytes: usage.captionsBytes },
    { label: "Thumbnail", bytes: usage.thumbnailBytes },
  ];
  const notifications = [
    { label: "Saved provider tickets", count: usage.tickets },
    { label: "Provider accepted", count: usage.providerAccepted },
    { label: "Provider rejected", count: usage.providerRejected },
    { label: "Device unregistered", count: usage.unregistered },
    { label: "Provider outcome unavailable", count: usage.unavailable },
    { label: "Foreground app acknowledgements", count: usage.foregroundAcks },
  ];

  return (
    <div className="metrics-delivery">
      <section aria-labelledby={id + "-replay"}>
        <h3 id={id + "-replay"}>Replay stream</h3>
        <p>Bytes enqueued by the replay gateway. Billed traffic is unavailable.</p>
        <dl className="metrics-costs">
          {replay.map(({ label, bytes }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{numberFormat.format(bytes)} bytes</dd>
            </div>
          ))}
        </dl>
      </section>
      <section aria-labelledby={id + "-notifications"}>
        <h3 id={id + "-notifications"}>Call notifications</h3>
        <p>Device delivery and OS display are unmeasured.</p>
        <dl className="metrics-costs">
          {notifications.map(({ label, count }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{numberFormat.format(count)}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

function CompositionObservations({ usage }: { usage: CompositionUsage | undefined }) {
  const id = useId();
  return (
    <section className="metrics-composition" aria-labelledby={id}>
      <h3 id={id}>Replay processing</h3>
      {usage ? (
        <>
          <p>
            Reports finalized for {usage.sealedAttempts} of {usage.attempts}{" "}
            {usage.attempts === 1 ? "attempt" : "attempts"}.
            {usage.sealedAttempts < usage.attempts
              ? " Other reports may be partial or missing."
              : ""}
          </p>
          <dl className="metrics-costs">
            <div>
              <dt>Attempts including retries</dt>
              <dd>{usage.attempts}</dd>
            </div>
            <div>
              <dt>Observed FFmpeg CPU time</dt>
              <dd>
                {usage.observedCpuMicros === null
                  ? "Unavailable"
                  : cpuSecondsFormat.format(usage.observedCpuMicros / 1_000_000) + " s"}
              </dd>
            </div>
            <div>
              <dt>Processes with CPU measurements</dt>
              <dd>{numberFormat.format(usage.measuredChildren)}</dd>
            </div>
            <div>
              <dt>Reported processes without CPU measurements</dt>
              <dd>{numberFormat.format(usage.unmeasuredChildren)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p>Replay processing history is unavailable for this chapter.</p>
      )}
      <p>Total CPU time and GPU usage are unavailable.</p>
    </section>
  );
}

function exactSeconds(duration: string, fractionalDigits: number) {
  const digits = duration.padStart(fractionalDigits + 1, "0");
  const seconds = numberFormat.format(BigInt(digits.slice(0, -fractionalDigits)));
  const fraction = digits.slice(-fractionalDigits).replace(/0+$/, "");
  return (fraction ? seconds + "." + fraction : seconds) + " s";
}

function RecordingObservations({ usage }: { usage: EgressUsage | undefined }) {
  const id = useId();
  return (
    <section className="metrics-recording" aria-labelledby={id}>
      <h3 id={id}>Track recording</h3>
      {usage ? (
        <>
          <p>
            Track times are added together, even when tracks overlap. Recordings without a measured
            duration are excluded from the total.
          </p>
          <dl className="metrics-costs">
            <div>
              <dt>Total observed track recording time</dt>
              <dd>
                {usage.observedRuntimeNs === null
                  ? "Unavailable"
                  : exactSeconds(usage.observedRuntimeNs, 9)}
              </dd>
            </div>
            <div>
              <dt>Recordings with a measured duration</dt>
              <dd>{numberFormat.format(usage.measuredRecordings)}</dd>
            </div>
            <div>
              <dt>Recordings with an unavailable duration</dt>
              <dd>{numberFormat.format(usage.unmeasuredRecordings)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p>Track recording measurements are unavailable for this chapter.</p>
      )}
    </section>
  );
}

function ParticipantObservations({ usage }: { usage: ParticipantUsage | undefined }) {
  const id = useId();
  return (
    <section className="metrics-participants" aria-labelledby={id}>
      <h3 id={id}>Chapter connections</h3>
      {usage ? (
        <>
          <p>
            Connection times are added together, even when connections overlap. The total excludes
            lobby time and connections without a measured join-to-departure duration.
          </p>
          <dl className="metrics-costs">
            <div>
              <dt>Total observed participant time</dt>
              <dd>
                {usage.observedParticipantMs === null
                  ? "Unavailable"
                  : exactSeconds(String(usage.observedParticipantMs), 3)}
              </dd>
            </div>
            <div>
              <dt>Connections with a measured duration</dt>
              <dd>{numberFormat.format(usage.measuredConnections)}</dd>
            </div>
            <div>
              <dt>Connections with an unavailable duration</dt>
              <dd>{numberFormat.format(usage.unmeasuredConnections)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p>Chapter connection history is unavailable.</p>
      )}
    </section>
  );
}

function ActivityPage({ page }: { page: UsageEconomicsPage }) {
  const { counts, stages } = sumUsage(page.chapters);
  const count = page.chapters.length;
  return (
    <>
      <section className="metrics-card" aria-labelledby="metrics-totals">
        <header className="metrics-section-heading">
          <h2 id="metrics-totals" tabIndex={-1} data-metrics-focus>
            Page totals
          </h2>
          <p role="status">
            {count} {count === 1 ? "chapter" : "chapters"} on this page
          </p>
        </header>
        <UsageCounts counts={counts} />
      </section>
      <div className="metrics-breakdown">
        <section className="metrics-card" aria-labelledby="metrics-stages">
          <h2 id="metrics-stages">Processing stages</h2>
          <StageTable stages={stages} label="Measured stages on this page" />
        </section>
        <section className="metrics-card" aria-labelledby="metrics-costs">
          <h2 id="metrics-costs">Rates and costs</h2>
          <dl className="metrics-costs">
            <div>
              <dt>Provider rates</dt>
              <dd>Unavailable</dd>
            </div>
            <div>
              <dt>Estimated cost</dt>
              <dd>Unavailable</dd>
            </div>
            <div>
              <dt>Reconciled cost</dt>
              <dd>Unavailable</dd>
            </div>
          </dl>
        </section>
      </div>
      <section className="metrics-card" aria-labelledby="metrics-chapters">
        <header className="metrics-section-heading">
          <h2 id="metrics-chapters">Chapters on this page</h2>
          <p>Creation dates in UTC</p>
        </header>
        <ul className="metrics-chapters">
          {page.chapters.map(
            (
              {
                createdAt,
                summary,
                deliveryUsage,
                compositionUsage,
                egressUsage,
                participantUsage,
              },
              index,
            ) => (
              <li key={createdAt + "/" + index}>
                <details>
                  <summary>
                    {chapterDate(createdAt)}
                    <span>
                      {numberFormat.format(summary.attempts)}{" "}
                      {summary.attempts === 1 ? "attempt" : "attempts"}
                    </span>
                  </summary>
                  <UsageCounts counts={summary} />
                  <StageTable stages={summary.stages} label="Measured stages for this chapter" />
                  <RecordingObservations usage={egressUsage} />
                  <ParticipantObservations usage={participantUsage} />
                  <DeliveryObservations usage={deliveryUsage} />
                  <CompositionObservations usage={compositionUsage} />
                </details>
              </li>
            ),
          )}
        </ul>
      </section>
    </>
  );
}
