import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [
      ...configDefaults.exclude,
      // The root test:mobile:scripts command runs these with node:test.
      "scripts/*.test.mjs",
    ],
  },
});
