import { describe, expect, it, vi } from "vitest";
import type { ChapterCompositionCommand } from "../../../../packages/validators/src/chapterComposition";
import { createChapterCompositionClient } from "./chapterCompositionClient";

const origin = "http://127.0.0.1:3211";
const secret = "test".repeat(8);
const command = {
  op: "compute",
  lease: { jobId: "job", attemptId: "attempt", leaseId: "lease" },
  observations: [
    { stage: "thumbnail", cpuMicros: 123 },
    { stage: "replayProbe", cpuMicros: null },
  ],
  sealed: true,
} satisfies ChapterCompositionCommand;

describe("composition compute transport", () => {
  it.each([true, false])(
    "sends the command and returns the boolean acknowledgement %s",
    async (ack) => {
      const fetchRequest = vi.fn<typeof fetch>().mockResolvedValue(Response.json(ack));
      const client = createChapterCompositionClient(origin, secret, fetchRequest);
      const result: boolean = await client.execute(command, new AbortController().signal);

      expect(result).toBe(ack);
      expect(fetchRequest).toHaveBeenCalledTimes(1);
      const [endpoint, init] = fetchRequest.mock.calls[0]!;
      expect(String(endpoint)).toBe(`${origin}/internal/chapter-composition`);
      expect(init).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
      expect(JSON.parse(String(init?.body))).toEqual(command);
    },
  );

  it.each([null, { accepted: true }, "true", 1])(
    "rejects malformed acknowledgement %j",
    async (ack) => {
      const client = createChapterCompositionClient(origin, secret, async () => Response.json(ack));
      await expect(client.execute(command, new AbortController().signal)).rejects.toThrow(
        "chapter_composition_service_request_failed",
      );
    },
  );

  it("rejects invalid observations before sending the command", async () => {
    const fetchRequest = vi.fn<typeof fetch>();
    const client = createChapterCompositionClient(origin, secret, fetchRequest);
    await expect(
      client.execute({ ...command, observations: [] }, new AbortController().signal),
    ).rejects.toThrow("chapter_composition_service_request_failed");
    expect(fetchRequest).not.toHaveBeenCalled();
  });
});
