import { getFunctionName, type FunctionReference } from "convex/server";
import { createInvitationFixture, family, type Row, type Tables } from "./invitationDb";

export type RecountFence = { jobId: string; version: number };

export function activeFamily(id: string, creationTime: number): Row {
  return { ...family(), _id: id, _creationTime: creationTime };
}

export function replay(
  chapter: number,
  options: {
    familyId?: string;
    environment?: "development" | "test";
    modern?: boolean;
    videoBytes?: number;
  } = {},
): Row {
  const chapterId = `chapter-${String(chapter).padStart(4, "0")}`;
  const familyId = options.familyId ?? "family";
  const environment = options.environment ?? "test";
  const prefix = `replays/${environment}/${chapterId}`;
  const object = (name: string, sizeBytes: number) => ({
    objectKey: `${prefix}/${name}`,
    objectVersion: "synthetic-version",
    sizeBytes,
    sha256: "a".repeat(64),
  });
  return {
    _id: `replay-${familyId}-${environment}-${chapterId}`,
    _creationTime: 500 - chapter,
    familyId,
    environment,
    chapterId,
    schemaVersion: options.modern ? 2 : 1,
    video: object("replay.mp4", options.videoBytes ?? 100),
    captions: object("captions.vtt", 20),
    ...(options.modern ? { thumbnail: object("thumbnail.jpg", 30) } : {}),
  };
}

export function createVaultReconciliationDb(overrides: Partial<Tables> = {}) {
  const f = createInvitationFixture({
    families: [activeFamily("family", 1)],
    chapterReplayPublications: [],
    vaultInventories: [],
    vaultReconciliationProgress: [],
    vaultReconciliationSweeps: [],
    jobs: [],
    deliveries: [],
    ...overrides,
  });
  const pages: { table: string; limit: number; size: number }[] = [];
  let failPublicationPage = false;
  let shortPublicationPage = false;
  const baseQuery = f.db.query;
  f.db.query = (table) => {
    const query = baseQuery(table);
    const withIndex = query.withIndex;
    query.withIndex = (index, build) => {
      const indexed = withIndex(index, build);
      indexed.paginate = async (options) => {
        if (table === "chapterReplayPublications" && failPublicationPage) {
          failPublicationPage = false;
          throw new Error("synthetic page failure");
        }
        const { cursor, numItems } = options;
        const limit = Reflect.get(options, "maximumRowsRead");
        if (limit !== numItems) throw new Error("missing explicit bound");
        const fields =
          table === "families" && index === "by_status"
            ? ["_creationTime", "_id"]
            : table === "chapterReplayPublications" && index === "by_family_environment_chapter"
              ? ["chapterId", "_creationTime", "_id"]
              : null;
        if (!fields) throw new Error("unexpected pagination index");
        const key = (row: Row) =>
          JSON.stringify(
            fields.map((field) =>
              field === "_creationTime" ? String(row[field]).padStart(8, "0") : row[field],
            ),
          );
        const rows = (await indexed.collect())
          .map((row) => ({ row, key: key(row) }))
          .filter((entry) => !cursor || entry.key > cursor)
          .sort((a, b) => (a.key < b.key ? -1 : 1));
        const shortPage = table === "chapterReplayPublications" && shortPublicationPage;
        if (shortPage) shortPublicationPage = false;
        const page = rows.slice(0, shortPage ? 1 : numItems);
        pages.push({ table, limit, size: page.length });
        return {
          page: page.map((entry) => entry.row),
          isDone: rows.length === page.length,
          continueCursor: page.at(-1)?.key ?? cursor ?? "",
        };
      };
      return indexed;
    };
    return query;
  };
  const ctx = {
    db: f.db,
    scheduler: {
      runAfter: async (
        delay: number,
        reference: FunctionReference<"mutation">,
        fence: RecountFence,
      ) =>
        f.db.insert("deliveries", {
          name: getFunctionName(reference),
          at: Date.now() + delay,
          fence,
        }),
    },
  };
  return {
    ...f,
    ctx,
    pages,
    failNextPublicationPage: () => {
      failPublicationPage = true;
    },
    shortenNextPublicationPage: () => {
      shortPublicationPage = true;
    },
    jobFor: (familyId: string) =>
      f.tables.jobs.find(
        (row) =>
          row.kind === "RECONCILE_STORAGE" &&
          Reflect.get(row.payload as object, "familyId") === familyId,
      ),
    inventoryFor: (familyId: string, environment = "test") =>
      f.tables.vaultInventories.find(
        (row) => row.familyId === familyId && row.environment === environment,
      ),
    latestFence: (jobId?: string) => {
      const delivery = [...f.tables.deliveries].reverse().find((row) => {
        const fence = row.fence as RecountFence;
        return !jobId || fence.jobId === jobId;
      });
      if (delivery?.name !== "vaultReconciliation:advance")
        throw new Error("missing recount delivery");
      return delivery.fence as RecountFence;
    },
  };
}
