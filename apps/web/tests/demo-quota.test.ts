import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/api/demo/quota/route";

describe("demo quota API", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["development", "production"])(
    "reports quota as unavailable in %s",
    async (environment) => {
      vi.stubEnv("NODE_ENV", environment);

      const response = await GET();

      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        ok: false,
        code: "demo_quota_unavailable",
      });
    },
  );
});
