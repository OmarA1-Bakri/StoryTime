"use client";

import { useClerk, useReverification } from "@clerk/nextjs";
import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { privacyExportSnapshotSchema } from "../../../../../packages/validators/src/privacyExportDelivery";
import { downloadPrivacyExport, readLatestPrivacyExport, submitPrivacyExport } from "./actions";
import { sameSession } from "./model";
import type {
  Failure,
  PrivacyExportDownloadResult,
  PrivacyExportReceipt,
  PrivacyExportResult,
} from "./model";

const statusText = {
  queued: "Your privacy export request is queued.",
  processing: "Your privacy export is being prepared.",
  ready: "Your privacy export is ready.",
  failed: "Your privacy export could not be prepared. You can request a new export.",
  expired: "Your privacy export expired. You can request a new export.",
} satisfies Record<PrivacyExportReceipt["status"], string>;

const problemText: Partial<Record<Failure, string>> = {
  denied: "This adult account no longer has access to privacy exports for this family.",
  account_changed: "Your adult account changed. Reload family setup to continue.",
  recent_auth: "Recent adult verification is required to request a privacy export.",
  verification_cancelled: "Adult verification was cancelled.",
  export_unavailable: "Privacy exports are unavailable in this environment.",
  rate_limited: "Too many attempts. Wait before requesting another privacy export.",
  invalid: "This request could not be confirmed. Refresh export status and try again.",
};

const downloadProblemText: Partial<Record<Failure, string>> = {
  ...problemText,
  recent_auth: "Recent adult verification is required to download a privacy export.",
  export_unavailable: "This download is no longer available. Refresh export status.",
  rate_limited: "Too many verification attempts. Wait before trying to download again.",
};

type CommandResult = PrivacyExportResult<PrivacyExportReceipt> | PrivacyExportDownloadResult;
type PanelState = PrivacyExportResult | null;

function startJsonDownload(snapshot: unknown) {
  const validated = privacyExportSnapshotSchema.parse(snapshot);
  const link = document.createElement("a");
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(validated, null, 2) + "\n"], { type: "application/json" }),
  );
  try {
    link.href = url;
    link.download = "storytime-privacy-export.json";
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

export function PrivacyExport({ familyId, sessionId }: { familyId: string; sessionId: string }) {
  const clerk = useClerk();
  const verify = useReverification((attempt: () => Promise<CommandResult>) => attempt());
  const title = useId();
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const restoreFocus = useRef<"opener" | "status" | undefined>(undefined);
  const requestId = useRef<string | undefined>(undefined);
  const inFlight = useRef(false);
  const [state, setState] = useState<PanelState>(null);
  const [problem, setProblem] = useState<Failure>();
  const [downloadFeedback, setDownloadFeedback] = useState<"started" | Failure>();
  const [limitedRequestId, setLimitedRequestId] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<"reading" | "submitting" | "downloading" | null>("reading");
  const receipt = state?.ok ? state.receipt : null;
  const downloadLimited = receipt !== null && receipt.requestId === limitedRequestId;

  const isCurrent = useCallback(
    () => panel.current?.isConnected === true && sameSession(sessionId, clerk.session?.id),
    [clerk, sessionId],
  );

  const refresh = useCallback(async () => {
    if (inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    setBusy("reading");
    setProblem(undefined);
    setDownloadFeedback(undefined);
    try {
      const next = await readLatestPrivacyExport(sessionId, familyId);
      if (!isCurrent()) return;
      if (!next.ok && (next.reason === "denied" || next.reason === "account_changed")) {
        requestId.current = undefined;
        setConfirming(false);
      }
      setState(next);
    } catch {
      if (isCurrent()) setState({ ok: false, reason: "unavailable" });
    } finally {
      inFlight.current = false;
      if (isCurrent()) setBusy(null);
    }
  }, [familyId, isCurrent, sessionId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useLayoutEffect(() => {
    if (confirming) cancel.current?.focus();
    else if (restoreFocus.current) {
      (restoreFocus.current === "status" ? status.current : opener.current)?.focus();
      restoreFocus.current = undefined;
    }
  }, [confirming]);

  async function verifiedAction(
    attempt: (canPrompt: boolean) => Promise<CommandResult>,
  ): Promise<CommandResult> {
    let attempts = 0;
    try {
      return (
        (await verify(async () => {
          if (!isCurrent()) return { ok: false, reason: "account_changed" };
          if (attempts === 2) return { ok: false, reason: "recent_auth" };
          const canPrompt = attempts++ === 0;
          if (!canPrompt) {
            const refreshed = await clerk.session?.getToken({ skipCache: true });
            if (!isCurrent()) return { ok: false, reason: "account_changed" };
            if (!refreshed) return { ok: false, reason: "recent_auth" };
          }
          return attempt(canPrompt);
        })) ?? { ok: false, reason: "verification_cancelled" }
      );
    } catch (error) {
      return {
        ok: false,
        reason: isReverificationCancelledError(error) ? "verification_cancelled" : "unavailable",
      } as const;
    } finally {
      inFlight.current = false;
      if (isCurrent()) setBusy(null);
    }
  }

  async function submit() {
    const attemptId = requestId.current;
    if (!attemptId || inFlight.current || !isCurrent()) return;
    inFlight.current = true;
    setBusy("submitting");
    setProblem(undefined);
    const result = await verifiedAction((canPrompt) =>
      submitPrivacyExport(sessionId, { familyId, requestId: attemptId }, canPrompt),
    );
    if (!isCurrent()) return;
    if (
      (result.ok && "receipt" in result) ||
      (!result.ok && (result.reason === "denied" || result.reason === "account_changed"))
    ) {
      setState(result);
      requestId.current = undefined;
      restoreFocus.current = "status";
      setConfirming(false);
    } else {
      setProblem(result.ok ? "unavailable" : result.reason);
    }
  }

  async function download() {
    if (receipt?.status !== "ready" || downloadLimited || inFlight.current || !isCurrent()) {
      return;
    }
    inFlight.current = true;
    setBusy("downloading");
    setDownloadFeedback(undefined);
    const result = await verifiedAction((canPrompt) =>
      downloadPrivacyExport(sessionId, { familyId, requestId: receipt.requestId }, canPrompt),
    );
    if (!isCurrent()) return;
    if (result.ok) {
      try {
        startJsonDownload("snapshot" in result ? result.snapshot : undefined);
        setDownloadFeedback("started");
      } catch {
        setDownloadFeedback("unavailable");
      }
      return;
    }
    switch (result.reason) {
      case "denied":
      case "account_changed":
      case "export_unavailable":
        status.current?.focus();
        setState(result);
        break;
      case "rate_limited":
        // The issuer's temporary limit includes a retry window. The archive's access cap is final.
        if (result.retryAfterSeconds === undefined) setLimitedRequestId(receipt.requestId);
        break;
    }
    setDownloadFeedback(result.reason);
  }

  const mayRequest =
    state?.ok && (receipt === null || receipt.status === "failed" || receipt.status === "expired");
  const issue = problem ?? (busy !== "reading" && state && !state.ok ? state.reason : undefined);
  const statusMessage = busy
    ? {
        reading: "Checking privacy export status…",
        submitting: "Verifying and requesting your privacy export…",
        downloading: "Verifying and preparing your privacy export download…",
      }[busy]
    : downloadFeedback === "started"
      ? "Your privacy export download started."
      : receipt
        ? statusText[receipt.status]
        : state?.ok
          ? "No privacy export is available for this family."
          : "";
  const downloadIssue =
    receipt?.status === "ready" && downloadLimited
      ? "This privacy export has reached its download limit."
      : downloadFeedback && downloadFeedback !== "started"
        ? (downloadProblemText[downloadFeedback] ?? "We couldn’t start the download. Try again.")
        : undefined;

  return (
    <section className="family-panel" ref={panel} aria-labelledby={title}>
      <h2 id={title}>Privacy rights export</h2>
      <p>
        Request a free export of eligible data for this family. Recent adult verification is
        required.
      </p>
      <p ref={status} role="status" tabIndex={-1}>
        {statusMessage}
      </p>
      {downloadIssue ? (
        <p role="alert">{downloadIssue}</p>
      ) : issue ? (
        <p role="alert">
          {problemText[issue] ??
            (problem
              ? "We couldn’t confirm your request. Retry to check whether it was received."
              : "Privacy export status is unavailable. Try refreshing.")}
        </p>
      ) : null}
      {confirming ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <p id={title + "-confirm"}>Request a privacy export for the selected family?</p>
          <div className="family-actions">
            <button
              type="button"
              className="family-secondary"
              ref={cancel}
              aria-disabled={Boolean(busy)}
              onClick={() => {
                if (inFlight.current) return;
                setProblem(undefined);
                restoreFocus.current = "opener";
                setConfirming(false);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              aria-describedby={title + "-confirm"}
              aria-disabled={Boolean(busy)}
            >
              {problem ? "Retry export request" : "Confirm export request"}
            </button>
          </div>
        </form>
      ) : (
        <div className="family-actions">
          {receipt?.status === "ready" ? (
            <button
              type="button"
              aria-disabled={Boolean(busy) || downloadLimited}
              onClick={() => void download()}
            >
              Download JSON
            </button>
          ) : null}
          {mayRequest ? (
            <button
              type="button"
              ref={opener}
              aria-disabled={Boolean(busy)}
              onClick={() => {
                if (inFlight.current || !isCurrent()) return;
                requestId.current ??= crypto.randomUUID();
                setProblem(undefined);
                setConfirming(true);
              }}
            >
              Request privacy export
            </button>
          ) : null}
          <button
            type="button"
            className="family-secondary"
            aria-disabled={Boolean(busy)}
            onClick={() => void refresh()}
          >
            Refresh export status
          </button>
        </div>
      )}
    </section>
  );
}
