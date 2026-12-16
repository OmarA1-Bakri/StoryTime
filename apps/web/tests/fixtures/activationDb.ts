import { createConsentFixture } from "./consentDb";
import type { Row } from "./invitationDb";

export function createActivationFixture() {
  const fixture = createConsentFixture({
    families: [],
    familyMembers: [],
    profiles: [],
    familyProfileAssignments: [],
    accessGrants: [],
    provisionalChildSlots: [],
    consentGrants: [],
    consentCommandReceipts: [],
    consentAuthorityLosses: [],
    recentAuthReceipts: [],
    noticeAcceptances: [],
  });

  function record(table: string, id: string): Row {
    const row = fixture.tables[table]?.find((row) => row._id === id);
    if (!row) throw new Error(`Missing persisted ${table} row ${id}`);
    return row;
  }

  return { ...fixture, record };
}
