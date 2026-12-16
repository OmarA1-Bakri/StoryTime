import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, "tests/e2e/**"],
    // Leave CPU capacity for other workspace suites, including FFmpeg tests.
    minWorkers: 1,
    maxWorkers: 4,
  },
});
