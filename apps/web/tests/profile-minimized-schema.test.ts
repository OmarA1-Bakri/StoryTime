import type { Validator } from "convex/values";
import { describe, expect, it, vi } from "vitest";

type ProfileValidator = Validator<unknown, "required" | "optional", string>;
const { default: schema } = await vi.importActual<{
  default: {
    tables: {
      profiles: {
        validator: ProfileValidator;
        " indexes"(): { indexDescriptor: string; fields: string[] }[];
      };
    };
  };
}>("../../../convex/schema");
const profiles = schema.tables.profiles;
const ownerUserId = "synthetic-owner";
const familyId = "synthetic-family";
const idTables = new Map([
  [ownerUserId, "users"],
  [familyId, "families"],
]);

function matches(value: unknown, validator: ProfileValidator): boolean {
  switch (validator.kind) {
    case "float64":
      return typeof value === "number";
    case "boolean":
    case "string":
      return typeof value === validator.kind;
    case "null":
      return value === null;
    case "literal":
      return value === validator.value;
    case "id":
      return typeof value === "string" && idTables.get(value) === validator.tableName;
    case "union":
      return validator.members.some((member) => matches(value, member));
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
      const fields = new Map<string, unknown>(Object.entries(value));
      return (
        [...fields.keys()].every((key) => Object.hasOwn(validator.fields, key)) &&
        Object.entries(validator.fields).every(([key, field]) =>
          fields.has(key) ? matches(fields.get(key), field) : field.isOptional === "optional",
        )
      );
    }
    default:
      throw new Error(`Unsupported profile validator kind ${validator.kind}`);
  }
}

const legacy = {
  ownerUserId,
  displayName: "Synthetic profile",
  ageBand: "6-8",
  replayAllowedForProfile: true,
  status: "active",
  createdAt: 10,
  updatedAt: 20,
};
const active = { ...legacy, familyId, tenantMigrationVersion: 1, avatarKey: "synthetic-avatar" };
const archived = {
  ownerUserId,
  familyId,
  tenantMigrationVersion: 1,
  displayName: "",
  ageBand: null,
  replayAllowedForProfile: false,
  status: "archived",
  createdAt: 10,
  updatedAt: 20,
};

describe("profile storage schema", () => {
  it("keeps the existing profile lookup indexes", () => {
    expect(profiles[" indexes"]()).toEqual([
      { indexDescriptor: "by_family_status", fields: ["familyId", "status"] },
      { indexDescriptor: "by_owner", fields: ["ownerUserId"] },
      { indexDescriptor: "by_owner_status", fields: ["ownerUserId", "status"] },
      { indexDescriptor: "by_status", fields: ["status"] },
    ]);
  });

  it.each([
    ["unmigrated active profile", legacy],
    ["migrated active profile with avatar", active],
    ["existing archived profile", { ...active, status: "archived" }],
    ["existing deleted profile", { ...legacy, status: "deleted" }],
    ["older supported age", { ...legacy, ageBand: "11-12" }],
    ["minimized archived profile", archived],
  ])("accepts a valid %s", (_name, profile) => {
    expect(matches(profile, profiles.validator)).toBe(true);
  });

  it.each([
    ["active profile with null age", { ...active, ageBand: null }],
    ["active profile with absent age", { ...active, ageBand: undefined }],
    ["active profile with unsupported age", { ...active, ageBand: "7-9" }],
    ["minimized active profile", { ...archived, status: "active" }],
    ["minimized deleted profile", { ...archived, status: "deleted" }],
    ["minimized profile retaining a name", { ...archived, displayName: legacy.displayName }],
    ["minimized profile retaining an avatar", { ...archived, avatarKey: active.avatarKey }],
    ["minimized profile allowing replay", { ...archived, replayAllowedForProfile: true }],
    ["minimized profile with the wrong family ID type", { ...archived, familyId: ownerUserId }],
    [
      "minimized profile with an unsupported migration version",
      { ...archived, tenantMigrationVersion: 0 },
    ],
  ])("rejects a malformed %s", (_name, profile) => {
    expect(matches(profile, profiles.validator)).toBe(false);
  });
});
