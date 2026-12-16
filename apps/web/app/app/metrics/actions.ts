"use server";

import { auth } from "@clerk/nextjs/server";
import {
  childModeStateSchema,
  usageEconomicsPageSchema,
  type UsageEconomicsPage,
} from "@storytime/validators";
import { cookies } from "next/headers";
import { z } from "zod";
import { callEnvironmentFrom } from "../calls/convex";
import { familySchema, opaqueIdSchema, sameSession } from "../calls/model";
import { handoffKey, parseHandoff } from "../child-mode/pending";
import { selectFamily } from "../family/convex";
import { cursorSchema } from "../preferences/model";

const inputSchema = z.object({
  familyId: opaqueIdSchema,
  cursor: cursorSchema.max(4096).nullable(),
});
const envelopeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.unknown() }),
  z.object({ status: z.literal("error"), errorData: z.object({ code: z.string() }).optional() }),
]);
const familyChoicesSchema = z.array(familySchema);

type Failure = typeof denied | typeof locked | typeof unavailable;
export type FamilyResult =
  | {
      kind: "families";
      families: z.infer<typeof familyChoicesSchema>;
      selectedFamilyId: string | null;
    }
  | Failure;
export type PageResult = { kind: "page"; page: UsageEconomicsPage } | Failure;

const denied = { kind: "denied" } as const;
const locked = { kind: "locked" } as const;
const unavailable = { kind: "unavailable" } as const;

function queryFailure(code?: string) {
  switch (code) {
    case "child_mode_locked":
      return locked;
    case "usage_access_denied":
    case "authentication_required":
    case "adult_not_registered":
    case "child_mode_session_unavailable":
      return denied;
    default:
      return unavailable;
  }
}

function normalized(error: unknown): Failure {
  if (error === denied) return denied;
  if (error === locked) return locked;
  return unavailable;
}

async function adultQuery(expectedSession: string) {
  const session = await auth();
  if (!session.userId || !sameSession(expectedSession, session.sessionId)) throw denied;
  const jar = await cookies();
  if (parseHandoff(jar.get(handoffKey(expectedSession))?.value)) throw locked;

  const environment = callEnvironmentFrom();
  const origin = new URL(process.env.NEXT_PUBLIC_CONVEX_URL ?? "");
  const local =
    origin.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname) &&
    (environment === "development" || environment === "test");
  if ((!local && origin.protocol !== "https:") || origin.href !== origin.origin + "/") {
    throw unavailable;
  }
  const audience = session.sessionClaims?.aud;
  const token = await (audience === "convex" ||
  (Array.isArray(audience) && audience.includes("convex"))
    ? session.getToken()
    : session.getToken({ template: "convex" }));
  if (!token) throw denied;

  async function query<T>(path: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
    const response = await fetch(origin.origin + "/api/query", {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
    });
    if (response.status === 401 || response.status === 403) throw denied;
    if (!response.ok && response.status !== 560) throw unavailable;
    const envelope = envelopeSchema.parse(await response.json());
    if (envelope.status === "error") throw queryFailure(envelope.errorData?.code);
    if (!response.ok) throw unavailable;
    return schema.parse(envelope.value);
  }

  const mode = await query("childMode:state", {}, childModeStateSchema);
  if (mode.state !== "adult") throw locked;
  return query;
}

export async function readMetricsFamilies(sessionId: string): Promise<FamilyResult> {
  try {
    const query = await adultQuery(sessionId);
    const families = await query("families:listMine", {}, familyChoicesSchema);
    return {
      kind: "families",
      families,
      selectedFamilyId: selectFamily(families) ?? null,
    };
  } catch (error) {
    return normalized(error);
  }
}

export async function readMetricsPage(
  sessionId: string,
  familyId: string,
  cursor: string | null,
): Promise<PageResult> {
  const input = inputSchema.safeParse({ familyId, cursor });
  if (!input.success) return denied;
  try {
    const query = await adultQuery(sessionId);
    const page = await query("usageEconomics:page", input.data, usageEconomicsPageSchema);
    return { kind: "page", page };
  } catch (error) {
    return normalized(error);
  }
}
