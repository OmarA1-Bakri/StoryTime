import { v } from "convex/values";
import { chapterCompositionCommandSchema } from "../packages/validators/src/chapterComposition";
import { internalMutation } from "./_generated/server";
import { executeChapterComposition, recoverComposition } from "./lib/chapterComposition";

export const execute = internalMutation({
  args: { body: v.string() },
  handler: async (ctx, { body }) => {
    const command = chapterCompositionCommandSchema.parse(JSON.parse(body));
    return executeChapterComposition(ctx, command, Date.now());
  },
});

export const recoverDue = internalMutation({
  args: {},
  handler: (ctx) => recoverComposition(ctx, Date.now()),
});
