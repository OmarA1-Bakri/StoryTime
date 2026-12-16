"use server";

import { auth } from "@clerk/nextjs/server";
import { childModeReturnPayloadSchema } from "@storytime/validators";
import { z } from "zod";
import { normalizeConvexCloudUrl } from "../../api/livekit/token/bridge";
import { failureFromCode, requestIdSchema, sameSession, type ActionResult } from "../calls/model";

const commandSchema = childModeReturnPayloadSchema.extend({
  callId: childModeReturnPayloadSchema.shape.lockId,
  requestId: requestIdSchema,
  action: z.enum(["stop", "help"]),
});

const responseSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.object({ ok: z.literal(true) }).strict() }),
  z.object({
    status: z.literal("error"),
    errorData: z.object({ code: z.string() }).optional(),
  }),
]);

export async function requestWebChildSafetyStop(
  expectedSession: string,
  input: z.input<typeof commandSchema>,
): Promise<ActionResult<{ ok: true }>> {
  const command = commandSchema.safeParse(input);
  if (!command.success) return { ok: false, reason: "invalid" };
  try {
    const session = await auth();
    if (!session.userId || !sameSession(expectedSession, session.sessionId)) {
      return { ok: false, reason: "account_changed" };
    }
    const origin = normalizeConvexCloudUrl(process.env.NEXT_PUBLIC_CONVEX_URL, {
      allowLocal: process.env.APP_ENV !== "production",
    });
    if (!origin) return { ok: false, reason: "unavailable" };
    const audience = session.sessionClaims?.aud;
    const token =
      audience === "convex" || (Array.isArray(audience) && audience.includes("convex"))
        ? await session.getToken()
        : await session.getToken({ template: "convex" });
    if (!token) return { ok: false, reason: "session" };

    const response = await fetch(`${origin}/api/mutation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        path: "childMode:requestSafetyStop",
        args: [command.data],
        format: "convex_encoded_json",
      }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) {
      return { ok: false, reason: "session" };
    }
    if (!response.ok && response.status !== 560) return { ok: false, reason: "unavailable" };
    const reply = responseSchema.safeParse(await response.json());
    if (!reply.success) return { ok: false, reason: "unavailable" };
    if (reply.data.status === "error") {
      return { ok: false, reason: failureFromCode(reply.data.errorData?.code ?? "") };
    }
    return response.ok
      ? { ok: true, value: reply.data.value }
      : { ok: false, reason: "unavailable" };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}
