import type { Doc } from "../_generated/dataModel";

export async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function syntheticTurnTargetDigest(
  job: Pick<Doc<"chapterTurnJobs">, "environment" | "_id" | "chapterId">,
  attempt: number,
  mode: "delete" | "expiry",
): Promise<string> {
  return sha256(
    JSON.stringify([
      "storytime:synthetic-turn-retention:v1",
      job.environment,
      job.chapterId,
      job._id,
      attempt,
      mode,
    ]),
  );
}
