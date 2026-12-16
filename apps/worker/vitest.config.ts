import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Media fixtures launch FFmpeg and FFprobe, which compete for CPU across test files.
    minWorkers: 1,
    maxWorkers: 2,
  },
});
