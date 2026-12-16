import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/api/demo/export/route";

describe("demo export API", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["development", "production"])(
    "reports export as unavailable in %s",
    async (environment) => {
      vi.stubEnv("NODE_ENV", environment);

      const response = await GET();

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        ok: false,
        code: "demo_export_unavailable",
      });
    },
  );
});
