import { expect, it, vi } from "vitest";
import type { ReplayUsageCommand } from "../../../packages/validators/src/deliveryUsage";
import { createReplayUsage } from "../app/api/replay/usage";

const scope = { chapterId: "chapter", resource: "video", grantId: "grant" } as const;

it("serializes the open, retries an exact lost checkpoint, and coalesces later enqueues", async () => {
  let opened!: () => void;
  let loseAck!: () => void;
  let checkpointStarted!: () => void;
  const open = new Promise<void>((resolve) => (opened = resolve));
  const checkpoint = new Promise<void>((resolve) => (checkpointStarted = resolve));
  const send = vi.fn<(command: ReplayUsageCommand) => Promise<void>>().mockResolvedValue(undefined);
  send.mockReturnValueOnce(open).mockImplementationOnce(async () => {
    checkpointStarted();
    await new Promise<void>((resolve) => (loseAck = resolve));
    throw new Error("synthetic lost acknowledgement");
  });
  const meter = createReplayUsage(scope, send);
  meter.enqueued(10);
  expect(send).toHaveBeenCalledTimes(1);
  opened();
  await checkpoint;
  meter.enqueued(7);
  meter.enqueued(3);
  const final = meter.finish();
  expect(meter.finish()).toBe(final);
  expect(send).toHaveBeenCalledTimes(2);
  loseAck();
  await final;
  const responseId = send.mock.calls[0][0].responseId;
  const progress = {
    kind: "checkpoint",
    chapterId: "chapter",
    resource: "video",
    responseId,
    bytes: 10,
    final: false,
  };
  expect(send.mock.calls.map(([command]) => command)).toEqual([
    { kind: "open", ...scope, responseId },
    progress,
    progress,
    { ...progress, bytes: 20, final: true },
  ]);
});

it("bounds failed open attempts and leaves the transfer unconfirmed", async () => {
  const send = vi
    .fn<(command: ReplayUsageCommand) => Promise<void>>()
    .mockRejectedValue(new Error());
  const meter = createReplayUsage(scope, send);
  meter.enqueued(10);
  await meter.finish();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(send.mock.calls[0][0]).toMatchObject({ kind: "open", ...scope });
});

it("sends the cumulative final even when both intermediate writes fail", async () => {
  let failed!: () => void;
  const failedTwice = new Promise<void>((resolve) => (failed = resolve));
  const send = vi.fn<(command: ReplayUsageCommand) => Promise<void>>().mockResolvedValue(undefined);
  send
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error())
    .mockImplementationOnce(async () => {
      failed();
      throw new Error();
    });
  const meter = createReplayUsage(scope, send);
  meter.enqueued(12);
  await failedTwice;
  meter.enqueued(8);
  await meter.finish();
  expect(send).toHaveBeenCalledTimes(4);
  expect(send.mock.calls[2]).toEqual(send.mock.calls[1]);
  expect(send.mock.calls[3][0]).toMatchObject({ kind: "checkpoint", bytes: 20, final: true });
});
