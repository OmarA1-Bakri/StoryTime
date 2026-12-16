import { getFunctionName, type FunctionReference } from "convex/server";
import { vi } from "vitest";
import { ISSUED_AT, type Database } from "./invitationDb";

type Context = {
  db: Database;
  scheduler: {
    runAt: (
      timestamp: number,
      reference: FunctionReference<"mutation">,
      args: Record<string, unknown>,
    ) => Promise<string>;
  };
};

type Result = { grantId: string; version: number; status: string } | null;
type Handler<Output> = {
  _handler: (ctx: Context, args: Record<string, unknown>) => Promise<Output>;
};

export function loadBetaHandlers() {
  return vi.importActual<{
    issue: Handler<Result>;
    extend: Handler<Result>;
    revoke: Handler<Result>;
    expire: Handler<Result>;
  }>("../../../../convex/betaGrants");
}

export function betaContext(db: Database): Context {
  return {
    db,
    scheduler: {
      runAt: (timestamp, reference, args) =>
        db.insert("scheduledBetaJobs", {
          timestamp,
          functionName: getFunctionName(reference),
          args,
        }),
    },
  };
}

export const GRANT_END = ISSUED_AT + 60_000;
