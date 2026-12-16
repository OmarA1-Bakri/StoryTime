export type NoticeVersions = {
  noticeVersion: string;
  termsVersion: string;
  privacyPolicyVersion: string;
};

export type NoticeReceipt = { status: "pending"; acceptedAt: number } | null;

export type NoticeAcceptance = NoticeVersions & {
  acceptedRecordingNotice: true;
  acceptedAiProcessingNotice: true;
  acceptedDeletionNotice: true;
};

const previewVersion = "2026-07-10";

type NoticeReview =
  | { status: "loading" | "error" }
  | { status: "update_required" | "review" | "received"; versions: NoticeVersions };

export function readNoticeReview(
  readVersions: () => NoticeVersions | undefined,
  readReceipt: () => NoticeReceipt | undefined,
): NoticeReview {
  try {
    const versions = readVersions();
    if (!versions) return { status: "loading" };
    if (
      versions.noticeVersion !== previewVersion ||
      versions.termsVersion !== previewVersion ||
      versions.privacyPolicyVersion !== previewVersion
    ) {
      return { status: "update_required", versions };
    }
    const receipt = readReceipt();
    if (receipt === undefined) return { status: "loading" };
    if (receipt === null) return { status: "review", versions };
    if (receipt.status === "pending") return { status: "received", versions };
    return { status: "error" };
  } catch {
    return { status: "error" };
  }
}

export function createNoticeSubmission() {
  let active = true;
  let pending = false;

  return {
    cancel() {
      active = false;
    },
    async submit(versions: NoticeVersions, accept: (args: NoticeAcceptance) => Promise<unknown>) {
      if (!active || pending) return "ignored";
      pending = true;
      try {
        await accept({
          ...versions,
          acceptedRecordingNotice: true,
          acceptedAiProcessingNotice: true,
          acceptedDeletionNotice: true,
        });
        return active ? "saved" : "ignored";
      } catch {
        return active ? "error" : "ignored";
      } finally {
        pending = false;
      }
    },
  };
}
