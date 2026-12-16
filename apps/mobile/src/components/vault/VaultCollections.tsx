import {
  CHAPTER_VAULT_MAX_PAGE_SIZE,
  chapterVaultPageSchema,
  chapterVaultScopesSchema,
  chapterVaultStorageSchema,
  type ChapterVaultEntry,
  type ChapterVaultScope,
} from "@storytime/validators/src/chapterVault";
import type { ConvexReactClient } from "convex/react";
import { makeFunctionReference } from "convex/server";
import { Link } from "expo-router";
import { useContext, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";
import { canReviewContinuation } from "../../lib/chapterContinuation";
import { chapterDate, chapterStatus, playbackTime, storageSize } from "../../lib/chapterVault";
import { Button } from "../ui/Button";
import { Text } from "../ui/Text";
import { PaletteContext } from "../ui/theme";
import { ChapterContinuation } from "./ChapterContinuation";
import { useVaultQuery, VaultDenied, VaultError, VaultLoading } from "./VaultRoute";
import { VaultStorageStatus } from "./VaultStorageStatus";

const scopesQuery = makeFunctionReference<"query", Record<string, never>, unknown>(
  "chapterVault:scopes",
);
const listQuery = makeFunctionReference<
  "query",
  ChapterVaultScope & { paginationOpts: { cursor: string | null; numItems: number } },
  unknown
>("chapterVault:list");
const storageQuery = makeFunctionReference<"query", { familyId: string }, unknown>(
  "chapterVault:storage",
);
const noArgs = {};

type CollectionProps = {
  client: ConvexReactClient;
  refresh: () => void;
  screen: "chapters" | "storage";
};

function scopeKey(scope: ChapterVaultScope) {
  return JSON.stringify([scope.familyId, scope.profileId ?? null]);
}

export function VaultCollections({ client, refresh, screen }: CollectionProps) {
  const scopes = useVaultQuery(client, scopesQuery, noArgs, chapterVaultScopesSchema.parse);
  const [selection, setSelection] = useState<string>();
  if (scopes.kind === "loading") return <VaultLoading>Loading family access…</VaultLoading>;
  if (scopes.kind === "denied") return <VaultDenied retry={refresh} />;
  if (scopes.kind !== "ready") return <VaultError retry={refresh} />;

  const readable = scopes.value.filter((scope) => screen === "chapters" || !scope.profileId);
  const scope = readable.find((candidate) => scopeKey(candidate) === selection) ?? readable[0];
  if (!scope) {
    return screen === "storage" ? (
      <Text accessibilityLiveRegion="polite">Family storage is available to family owners.</Text>
    ) : (
      <>
        <Text>There are no family chapters available to this account.</Text>
        <Link href="/(adult)/dashboard" asChild>
          <Button>Open family dashboard</Button>
        </Link>
      </>
    );
  }

  return (
    <>
      {readable.length > 1 ? (
        <View style={styles.stack}>
          <Text variant="label">
            {screen === "storage" ? "Choose a family" : "Choose a family or assigned profile"}
          </Text>
          {readable.map((candidate, index) => {
            const key = scopeKey(candidate);
            const label = candidate.profileId ? "Assigned profile" : "Family";
            return (
              <Button
                key={key}
                tone={key === scopeKey(scope) ? "primary" : "secondary"}
                accessibilityState={{ selected: key === scopeKey(scope) }}
                onPress={() => setSelection(key)}
              >
                {label} {index + 1}
              </Button>
            );
          })}
        </View>
      ) : null}
      {screen === "storage" ? (
        <FamilyStorage
          key={scopeKey(scope)}
          client={client}
          familyId={scope.familyId}
          refresh={refresh}
        />
      ) : (
        <Chapters key={scopeKey(scope)} client={client} refresh={refresh} scope={scope} />
      )}
    </>
  );
}

function Chapters({
  client,
  scope,
  refresh,
}: {
  client: ConvexReactClient;
  scope: ChapterVaultScope;
  refresh: () => void;
}) {
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const cursor = cursors[cursors.length - 1];
  return (
    <ChapterPage
      key={cursor ?? "first"}
      client={client}
      scope={scope}
      cursor={cursor}
      previous={cursors.length > 1 ? () => setCursors(cursors.slice(0, -1)) : undefined}
      next={(nextCursor) => setCursors([...cursors, nextCursor])}
      refresh={refresh}
    />
  );
}

function ChapterPage({
  client,
  scope,
  cursor,
  previous,
  next,
  refresh,
}: {
  client: ConvexReactClient;
  scope: ChapterVaultScope;
  cursor: string | null;
  previous?: () => void;
  next: (cursor: string) => void;
  refresh: () => void;
}) {
  const args = useMemo(
    () => ({ ...scope, paginationOpts: { cursor, numItems: CHAPTER_VAULT_MAX_PAGE_SIZE } }),
    [cursor, scope],
  );
  const result = useVaultQuery(client, listQuery, args, chapterVaultPageSchema.parse);
  if (result.kind === "loading") return <VaultLoading>Loading saved chapters…</VaultLoading>;
  if (result.kind === "denied") return <VaultDenied retry={refresh} />;
  if (result.kind !== "ready") return <VaultError retry={refresh} />;

  const { page, continueCursor, isDone } = result.value;
  return (
    <>
      {page.length ? (
        page.map((entry) => <ChapterCard key={entry.chapterId} entry={entry} />)
      ) : (
        <Text accessibilityLiveRegion="polite">
          {cursor === null && isDone
            ? "Saved chapters will appear here after your family’s calls."
            : "There are no visible chapters on this page."}
        </Text>
      )}
      {!page.length && cursor === null && isDone ? (
        <Link href="/(adult)/calls" asChild>
          <Button>Open family calls</Button>
        </Link>
      ) : null}
      {!isDone && continueCursor && continueCursor !== cursor ? (
        <Button tone="secondary" onPress={() => next(continueCursor)}>
          Next chapters
        </Button>
      ) : null}
      {previous ? (
        <Button tone="secondary" onPress={previous}>
          Previous chapters
        </Button>
      ) : null}
    </>
  );
}

function ChapterCard({ entry }: { entry: ChapterVaultEntry }) {
  const palette = useContext(PaletteContext);
  const date = chapterDate(entry.createdAt);
  return (
    <View style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <Text variant="label" accessibilityRole="header">
        Chapter from {date}
      </Text>
      <Text accessibilityLiveRegion="polite">{chapterStatus(entry)}</Text>
      {entry.replay ? (
        <Text>
          {playbackTime(entry.replay.durationMs / 1000)} · {storageSize(entry.replay.sizeBytes)}
        </Text>
      ) : null}
      <Link
        href={{
          pathname: "/(adult)/replay/[recordingId]",
          params: { recordingId: entry.chapterId },
        }}
        asChild
      >
        <Button tone="secondary" accessibilityLabel={`Open chapter from ${date}`}>
          Open chapter
        </Button>
      </Link>
      {canReviewContinuation(entry) ? <ChapterContinuation chapterId={entry.chapterId} /> : null}
    </View>
  );
}

function FamilyStorage({
  client,
  familyId,
  refresh,
}: {
  client: ConvexReactClient;
  familyId: string;
  refresh: () => void;
}) {
  const args = useMemo(() => ({ familyId }), [familyId]);
  const result = useVaultQuery(client, storageQuery, args, chapterVaultStorageSchema.parse);
  if (result.kind === "loading") return <VaultLoading>Loading family storage…</VaultLoading>;
  if (result.kind === "denied") return <VaultDenied retry={refresh} />;
  if (result.kind !== "ready") return <VaultError retry={refresh} />;
  return <VaultStorageStatus storage={result.value} retry={refresh} />;
}

const styles = StyleSheet.create({
  stack: { gap: 12 },
  card: { borderRadius: 20, borderWidth: 1, padding: 16, gap: 10 },
});
