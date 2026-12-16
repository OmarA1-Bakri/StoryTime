import type { ValidatorJSON } from "convex/values";
import { describe, expect, it, vi } from "vitest";

const { default: schema } = await vi.importActual<{ default: { export(): string } }>(
  "../../../convex/schema",
);
const { tables } = JSON.parse(schema.export()) as {
  tables: Array<{
    tableName: string;
    documentType: ValidatorJSON;
    indexes: Array<{ indexDescriptor: string; fields: string[] }>;
  }>;
};

const legacyTables = [
  {
    tableName: "presence",
    profileOptional: true,
    sessionOptional: false,
    existingIndexes: { by_session: ["sessionId"], by_participant: ["participantId"] },
  },
  {
    tableName: "storyChoices",
    profileOptional: false,
    sessionOptional: false,
    existingIndexes: { by_session: ["sessionId"], by_campaign: ["campaignId"] },
  },
  {
    tableName: "assets",
    profileOptional: true,
    sessionOptional: true,
    existingIndexes: {
      by_owner: ["ownerUserId"],
      by_session: ["sessionId"],
      by_recording: ["recordingId"],
      by_key: ["bucket", "key"],
    },
  },
  {
    tableName: "usageLedger",
    profileOptional: true,
    sessionOptional: true,
    existingIndexes: { by_user: ["userId"], by_session: ["sessionId"] },
  },
  {
    tableName: "safetyEvents",
    profileOptional: true,
    sessionOptional: true,
    existingIndexes: { by_session: ["sessionId"] },
  },
];

describe.each(legacyTables)("$tableName schema", (legacy) => {
  const table = tables.find(({ tableName }) => tableName === legacy.tableName);
  if (!table) throw new Error(`Missing ${legacy.tableName} table in Convex schema`);

  it("supports exact profile lookup independently of session and retains the existing indexes", () => {
    expect(table.indexes).toEqual(
      expect.arrayContaining(
        Object.entries({ ...legacy.existingIndexes, by_profile: ["profileId"] }).map(
          ([indexDescriptor, fields]) => ({ indexDescriptor, fields }),
        ),
      ),
    );
  });

  it("preserves the legacy profile and session ID requirements", () => {
    expect(table.documentType).toMatchObject({
      type: "object",
      value: {
        profileId: {
          fieldType: { type: "id", tableName: "profiles" },
          optional: legacy.profileOptional,
        },
        sessionId: {
          fieldType: { type: "id", tableName: "sessions" },
          optional: legacy.sessionOptional,
        },
      },
    });
  });
});

describe("safetyEvents turn lookup", () => {
  const table = tables.find(({ tableName }) => tableName === "safetyEvents");
  if (!table) throw new Error("Missing safetyEvents table in Convex schema");

  it("registers the exact turn key and preserves optional legacy references", () => {
    expect(table.indexes).toContainEqual({ indexDescriptor: "by_turn", fields: ["turnId"] });
    expect(table.documentType).toMatchObject({
      type: "object",
      value: {
        turnId: { fieldType: { type: "id", tableName: "turns" }, optional: true },
        userId: { fieldType: { type: "id", tableName: "users" }, optional: true },
      },
    });
  });

  it("finds turn-only and contradictory references by exact turn ID", () => {
    const turnOnly = { turnId: "target-turn" };
    const contradictory = {
      turnId: "target-turn",
      sessionId: "other-session",
      profileId: "other-profile",
    };
    const otherTurn = {
      turnId: "other-turn",
      sessionId: "target-session",
      profileId: "target-profile",
    };
    const noTurn = { sessionId: "target-session", profileId: "target-profile" };
    const rows: Array<Record<string, string>> = [turnOnly, contradictory, otherTurn, noTurn];

    function lookup(indexDescriptor: string, id: string) {
      const index = table?.indexes.find((entry) => entry.indexDescriptor === indexDescriptor);
      if (!index) throw new Error(`Missing safetyEvents index ${indexDescriptor}`);
      expect(index.fields).toHaveLength(1);
      return rows.filter((row) => row[index.fields[0]] === id);
    }

    expect(lookup("by_turn", "target-turn")).toEqual([turnOnly, contradictory]);
    expect(lookup("by_session", "target-session")).toEqual([otherTurn, noTurn]);
    expect(lookup("by_profile", "target-profile")).toEqual([otherTurn, noTurn]);
  });
});

describe("recordings schema", () => {
  const table = tables.find(({ tableName }) => tableName === "recordings");
  if (!table) throw new Error("Missing recordings table in Convex schema");

  it("supports exact campaign lookup independently of profile and session", () => {
    expect(table.indexes).toEqual(
      expect.arrayContaining([
        { indexDescriptor: "by_campaign", fields: ["campaignId"] },
        { indexDescriptor: "by_session", fields: ["sessionId"] },
        { indexDescriptor: "by_profile", fields: ["profileId"] },
        { indexDescriptor: "by_owner", fields: ["ownerUserId"] },
        { indexDescriptor: "by_status", fields: ["status"] },
      ]),
    );
  });

  it("preserves the required legacy campaign, session, profile, and owner IDs", () => {
    expect(table.documentType).toMatchObject({
      type: "object",
      value: {
        campaignId: { fieldType: { type: "id", tableName: "campaigns" }, optional: false },
        sessionId: { fieldType: { type: "id", tableName: "sessions" }, optional: false },
        profileId: { fieldType: { type: "id", tableName: "profiles" }, optional: false },
        ownerUserId: { fieldType: { type: "id", tableName: "users" }, optional: false },
      },
    });
  });
});
