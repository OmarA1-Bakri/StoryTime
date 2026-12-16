import { getFunctionName, type FunctionReference } from "convex/server";
import { createInvitationFixture } from "./invitationDb";
import type { Tables } from "./invitationDb";

type ScheduledMutation = FunctionReference<"mutation", "public" | "internal">;

export function createConsentFixture(overrides: Partial<Tables> = {}) {
  const fixture = createInvitationFixture({
    scheduledConsentJobs: [],
    recentAuthReceipts: [],
    ...overrides,
  });
  const insert = fixture.db.insert;
  const query = fixture.db.query;
  let failNextAudit = false;
  let failNextSchedule = false;

  fixture.db.query = (table) => {
    const base = query(table);
    if (table !== "consentGrants") return base;

    return {
      ...base,
      withIndex(index, build) {
        const indexed = base.withIndex(index, build);
        if (index !== "by_subject") return indexed;

        return {
          ...indexed,
          order(direction) {
            const ordered = indexed.order(direction);
            return {
              ...ordered,
              async first() {
                // Convex appends _creationTime to the index after the equal subject fields.
                const rows = await ordered.collect();
                return (direction === "desc" ? rows.at(-1) : rows[0]) ?? null;
              },
            };
          },
        };
      },
    };
  };

  fixture.db.insert = async (table, value) => {
    const id = await insert(table, value);
    if (table === "auditLogs" && failNextAudit) {
      failNextAudit = false;
      throw new Error("synthetic audit write failure");
    }
    return id;
  };

  const scheduler = {
    runAt: async (
      timestamp: number,
      reference: ScheduledMutation,
      args: Record<string, unknown>,
    ) => {
      const id = await fixture.db.insert("scheduledConsentJobs", {
        timestamp,
        functionName: getFunctionName(reference),
        args: { ...args },
      });
      if (failNextSchedule) {
        failNextSchedule = false;
        throw new Error("synthetic consent schedule failure");
      }
      return id;
    },
  };

  const asAdult = (userId: string | null, claims: Record<string, unknown> = {}) => ({
    ...fixture.asAdult(userId, claims),
    scheduler,
  });

  return {
    ...fixture,
    asAdult,
    scheduler,
    failNextAudit() {
      failNextAudit = true;
    },
    failNextSchedule() {
      failNextSchedule = true;
    },
  };
}
