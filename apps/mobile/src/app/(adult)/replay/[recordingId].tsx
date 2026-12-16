import type { ConvexReactClient } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { Link, useLocalSearchParams } from "expo-router";
import { useCallback, useLayoutEffect, useMemo, useState } from "react";
import { AdultReverificationProvider } from "../../../components/profile/AdultReverification";
import { Text } from "../../../components/ui/Text";
import { Button } from "../../../components/ui/Button";
import {
  ChapterRemovalControls,
  useChapterRemoval,
} from "../../../components/vault/ChapterDeletion";
import { PrivateReplay } from "../../../components/vault/PrivateReplay";
import {
  useVaultQuery,
  VaultDenied,
  VaultError,
  VaultLoading,
  VaultRoute,
} from "../../../components/vault/VaultRoute";
import {
  chapterDeletionStatusMessage,
  latestChapterDeletionStatus,
  readChapterDeletionStatus,
} from "../../../lib/chapterDeletion";
import {
  chapterDate,
  chapterStatus,
  playbackTime,
  readChapterAddress,
  readChapterDetail,
  storageSize,
} from "../../../lib/chapterVault";

const detailQuery = makeFunctionReference<"query", { chapterId: string }, unknown>(
  "chapterVault:detail",
);
const deletionStatusQuery = makeFunctionReference<"query", { chapterId: string }, unknown>(
  "chapterDeletion:getChapterDeletionStatus",
);

export default function ReplayDetail() {
  const { recordingId } = useLocalSearchParams();
  const chapterId = readChapterAddress(recordingId);
  return (
    <VaultRoute
      title="Chapter replay"
      navigation={
        <Link href="/(adult)/memory-vault" replace asChild>
          <Button tone="secondary">Back to Memory Vault</Button>
        </Link>
      }
    >
      {({ client, getBearer, refresh }) =>
        chapterId ? (
          <AdultReverificationProvider key={chapterId}>
            <ChapterDetail
              chapterId={chapterId}
              client={client}
              getBearer={getBearer}
              refresh={refresh}
            />
          </AdultReverificationProvider>
        ) : (
          <Text accessibilityRole="alert">This chapter is unavailable.</Text>
        )
      }
    </VaultRoute>
  );
}

function ChapterDetail({
  chapterId,
  client,
  getBearer,
  refresh,
}: {
  chapterId: string;
  client: ConvexReactClient;
  getBearer: () => Promise<string | null>;
  refresh: () => void;
}) {
  const args = useMemo(() => ({ chapterId }), [chapterId]);
  const read = useCallback((value: unknown) => readChapterDetail(value, chapterId), [chapterId]);
  const detail = useVaultQuery(client, detailQuery, args, read);
  const deletion = useVaultQuery(client, deletionStatusQuery, args, readChapterDeletionStatus);
  const watched = deletion.kind === "ready" ? deletion.value : null;
  const [lastObserved, setLastObserved] = useState(watched);
  const observed = latestChapterDeletionStatus(watched, lastObserved);
  useLayoutEffect(() => {
    if (watched) setLastObserved((previous) => latestChapterDeletionStatus(watched, previous));
  }, [watched]);
  const entry = detail.kind === "ready" ? detail.value : null;
  const removal = useChapterRemoval(
    client,
    chapterId,
    deletion.kind === "ready" && !observed && entry !== null && entry.status !== "DELETING",
  );
  const receipt = removal.state.kind === "accepted" ? removal.state.receipt : null;
  const status = latestChapterDeletionStatus(observed, receipt);

  if (deletion.kind === "loading") return <VaultLoading>Checking chapter access…</VaultLoading>;
  if (deletion.kind === "denied") return <VaultDenied retry={refresh} />;
  if (deletion.kind !== "ready") return <VaultError retry={refresh} />;
  // A scoped receipt can outlive the detail row. A local receipt alone cannot restore access
  // after both server queries stop returning the chapter.
  if (status && (watched || entry)) {
    return (
      <>
        <Text
          accessibilityLiveRegion="polite"
          accessibilityRole={status.status === "partial" ? "alert" : undefined}
        >
          {chapterDeletionStatusMessage(status.status)}
        </Text>
        {status.status === "completed" ? null : (
          <Button tone="secondary" onPress={refresh}>
            Check removal status
          </Button>
        )}
      </>
    );
  }
  if (detail.kind === "loading") return <VaultLoading>Loading saved chapter…</VaultLoading>;
  if (detail.kind === "denied") return <VaultDenied retry={refresh} />;
  if (detail.kind !== "ready") return <VaultError retry={refresh} />;
  if (!entry) return <VaultDenied retry={refresh} />;
  if (entry.status === "DELETING") {
    return (
      <>
        <Text accessibilityLiveRegion="polite">{chapterStatus(entry)}</Text>
        <Button tone="secondary" onPress={refresh}>
          Check removal status
        </Button>
      </>
    );
  }
  if (removal.state.kind !== "idle") {
    return <ChapterRemovalControls removal={removal} refresh={refresh} />;
  }
  return (
    <>
      <Text variant="label">Chapter from {chapterDate(entry.createdAt)}</Text>
      <Text accessibilityLiveRegion="polite">{chapterStatus(entry)}</Text>
      {entry.status === "RECOVERABLE_FAILURE" ? (
        <Button tone="secondary" onPress={refresh}>
          Check replay status
        </Button>
      ) : null}
      {entry.status === "READY" ? (
        <>
          <Text>
            {playbackTime(entry.replay.durationMs / 1000)} · {storageSize(entry.replay.sizeBytes)}
          </Text>
          {entry.replay.canPlay ? (
            <>
              <Text>
                Voices are from the recorded chapter. Story elements and illustrations may be
                AI-assisted.
              </Text>
              <PrivateReplay
                key={entry.updatedAt}
                chapterId={chapterId}
                replay={entry.replay}
                getBearer={getBearer}
                checkAccess={refresh}
              />
            </>
          ) : null}
        </>
      ) : null}
      <ChapterRemovalControls removal={removal} refresh={refresh} />
    </>
  );
}
