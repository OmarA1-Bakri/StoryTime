export const replayReaderPath = "/v1/read";
export const replaySliceLimit = 1024 * 1024;
export const replayReaderKeyPattern = /^[a-f0-9]{64}$/;
export const replayHeader = {
  key: "x-storytime-replay-object",
  version: "x-storytime-replay-version",
  size: "x-storytime-replay-size",
  sha256: "x-storytime-replay-sha256",
  offset: "x-storytime-replay-offset",
  length: "x-storytime-replay-length",
};
