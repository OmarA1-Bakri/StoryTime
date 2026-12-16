import { z } from "zod";
import { renderChapterRecap } from "./chapterRecap";
import { chapterSetupCategories, resolveChapterSetupSeed } from "./chapterSetup";

const choicesSchema = z
  .array(
    z
      .object({
        category: z.string(),
        optionId: z.string(),
        label: z.string(),
        role: z.enum(["remote", "child"]),
        sequence: z.number().int().safe(),
        decidedAt: z.number().int().nonnegative().safe(),
      })
      .strict(),
  )
  .length(chapterSetupCategories.length);

const ageBands = ["6-8", "9-10", "11-12"] as const;

/** Build catalogue copy from stored choice rows after the caller verifies the source lock. */
export function buildContinuity(choices: unknown): { title: string; summary: string } | null {
  const parsed = choicesSchema.safeParse(choices);
  if (!parsed.success) return null;

  const rows = parsed.data;
  const inOrder = rows.every(
    (row, index) =>
      row.category === chapterSetupCategories[index] &&
      row.sequence === index + 1 &&
      row.role === (index % 2 === 0 ? "child" : "remote"),
  );
  if (!inOrder) return null;

  const ids = Object.fromEntries(rows.map((row) => [row.category, row.optionId]));
  for (const ageBand of ageBands) {
    const options = resolveChapterSetupSeed(ageBand, ids);
    if (!options) continue;
    if (
      !chapterSetupCategories.every(
        (category, index) => options[category].label === rows[index].label,
      )
    ) {
      return null;
    }

    return renderChapterRecap(options);
  }
  return null;
}
