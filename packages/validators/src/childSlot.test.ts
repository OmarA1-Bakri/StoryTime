import { describe, expect, it } from "vitest";
import {
  PROVISIONAL_SLOT_TTL_MS,
  PROVISIONAL_SLOT_VERSION,
  provisionalEligibilitySchema,
} from "./index";

const eligibility = { jurisdiction: "US", ageBand: "6-8" };

describe("provisional child slot eligibility", () => {
  it.each([
    eligibility,
    { jurisdiction: "TH", ageBand: "9-10" },
    { jurisdiction: "ZZ", ageBand: "6-8" },
  ])("accepts $jurisdiction and $ageBand by syntax", (input) => {
    expect(provisionalEligibilitySchema.parse(input)).toEqual(input);
  });

  it.each(["us", "U1", "USA", " US", "US\n", "ÜS", "", null])(
    "rejects malformed jurisdiction %j",
    (jurisdiction) => {
      expect(provisionalEligibilitySchema.safeParse({ ...eligibility, jurisdiction }).success).toBe(
        false,
      );
    },
  );

  it.each(["11-12", "6–8", " 6-8", 8])("rejects unsupported age band %j", (ageBand) => {
    expect(provisionalEligibilitySchema.safeParse({ ...eligibility, ageBand }).success).toBe(false);
  });

  it.each([{ jurisdiction: "US" }, { ageBand: "6-8" }])(
    "requires both eligibility fields (%j)",
    (input) => {
      expect(provisionalEligibilitySchema.safeParse(input).success).toBe(false);
    },
  );

  it.each([
    { displayName: "Fixture" },
    { dateOfBirth: "2018-01-01" },
    { avatarKey: "fixture-avatar" },
    { preferences: ["space"] },
    { childProfileId: "fixture-child" },
    { expiresAt: 0 },
  ])("rejects an extra field (%j)", (extra) => {
    expect(provisionalEligibilitySchema.safeParse({ ...eligibility, ...extra }).success).toBe(
      false,
    );
  });

  it("exports the initial slot version and synthetic 30-minute lifetime", () => {
    expect(PROVISIONAL_SLOT_VERSION).toBe(1);
    expect(PROVISIONAL_SLOT_TTL_MS).toBe(1_800_000);
  });
});
