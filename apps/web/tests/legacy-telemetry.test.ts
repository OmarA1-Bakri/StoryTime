import { expect, it, vi } from "vitest";
import * as telemetry from "../../../convex/telemetry";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    internalQuery: convex.internalQueryGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

it.each(["listForSession", "track"])("does not register telemetry:%s", (name) => {
  expect(telemetry).not.toHaveProperty(name);
});
