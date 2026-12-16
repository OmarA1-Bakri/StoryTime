import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readMetricsFamilies, readMetricsPage } from "../app/app/metrics/actions";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn() }));

const sessionId = "sess_metrics";
const familyId = "family_owned";
const getToken = vi.fn();
const fetchQuery = vi.fn<typeof fetch>();

function response(value: unknown) {
  return Response.json({ status: "success", value });
}

function failure(code: string) {
  return Response.json(
    { status: "error", errorData: { code }, errorMessage: "private diagnostic" },
    { status: 560 },
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://metrics.invalid");
  vi.stubGlobal("fetch", fetchQuery);
  vi.mocked(auth).mockResolvedValue({
    userId: "adult",
    sessionId,
    getToken,
  } as unknown as Awaited<ReturnType<typeof auth>>);
  vi.mocked(cookies).mockResolvedValue({ get: () => undefined } as Awaited<
    ReturnType<typeof cookies>
  >);
  getToken.mockResolvedValue("synthetic-token");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("authenticated metrics reads", () => {
  it("returns active family choices in selector order with only the fields the view needs", async () => {
    fetchQuery
      .mockResolvedValueOnce(response({ state: "adult" }))
      .mockResolvedValueOnce(response([{ _id: familyId, createdAt: 0, extra: "private" }]));
    expect(await readMetricsFamilies(sessionId)).toEqual({
      kind: "families",
      families: [{ _id: familyId, createdAt: 0 }],
      selectedFamilyId: familyId,
    });
    expect(JSON.parse(String(fetchQuery.mock.calls[1][1]?.body))).toEqual({
      path: "families:listMine",
      args: [{}],
      format: "convex_encoded_json",
    });
  });

  it("checks the session and pending handoff before querying", async () => {
    expect(await readMetricsPage("another_session", familyId, null)).toEqual({ kind: "denied" });
    vi.mocked(cookies).mockResolvedValue({
      get: () => ({ value: "call_1.00000000-0000-4000-8000-000000000001" }),
    } as unknown as Awaited<ReturnType<typeof cookies>>);
    expect(await readMetricsFamilies(sessionId)).toEqual({ kind: "locked" });
    expect(getToken).not.toHaveBeenCalled();
    expect(fetchQuery).not.toHaveBeenCalled();
  });

  it("does not request metrics when the server reports a child lock", async () => {
    fetchQuery.mockResolvedValueOnce(
      response({ state: "child", lockId: "lock", revision: 1, callId: "call", canReturn: true }),
    );
    expect(await readMetricsPage(sessionId, familyId, null)).toEqual({ kind: "locked" });
    expect(fetchQuery).toHaveBeenCalledTimes(1);
  });

  it("passes an opaque cursor to the owner-gated query with uncached transport", async () => {
    const page = { chapters: [], nextCursor: "a/+opaque==" };
    fetchQuery
      .mockResolvedValueOnce(response({ state: "adult" }))
      .mockResolvedValueOnce(response(page));
    expect(await readMetricsPage(sessionId, familyId, "prior/+opaque==")).toEqual({
      kind: "page",
      page,
    });
    const [url, request] = fetchQuery.mock.calls[1];
    expect(url).toBe("https://metrics.invalid/api/query");
    expect(request).toMatchObject({ method: "POST", cache: "no-store", redirect: "error" });
    expect(JSON.parse(String(request?.body))).toEqual({
      path: "usageEconomics:page",
      args: [{ familyId, cursor: "prior/+opaque==" }],
      format: "convex_encoded_json",
    });
  });

  it.each([
    ["usage_access_denied", "denied"],
    ["child_mode_locked", "locked"],
    ["usage_page_invalid", "unavailable"],
    ["usage_limit_exceeded", "unavailable"],
    ["provider detail", "unavailable"],
  ])("normalizes %s to %s without leaking backend diagnostics", async (code, kind) => {
    fetchQuery
      .mockResolvedValueOnce(response({ state: "adult" }))
      .mockResolvedValueOnce(failure(code));
    expect(await readMetricsPage(sessionId, familyId, null)).toEqual({ kind });
  });

  it("rejects malformed responses and additional summary fields", async () => {
    fetchQuery
      .mockResolvedValueOnce(response({ state: "adult" }))
      .mockResolvedValueOnce(
        response({ chapters: [{ createdAt: 0, chapterId: "private_chapter" }], nextCursor: null }),
      );
    expect(await readMetricsPage(sessionId, familyId, null)).toEqual({ kind: "unavailable" });
  });
});
