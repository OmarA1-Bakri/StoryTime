import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

export const runtime = "nodejs";

const tokenRequestSchema = z
  .object({
    sessionId: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-zA-Z0-9_-]+$/),
  })
  .strict();

function errorResponse(status: number, error: string) {
  return Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
}

export async function POST(request: Request) {
  const { userId } = await auth();
  if (!userId) return errorResponse(401, "unauthorized");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, "invalid_json");
  }

  const parsed = tokenRequestSchema.safeParse(body);
  if (!parsed.success) return errorResponse(400, "invalid_request");

  return errorResponse(503, "media_authorization_unavailable");
}
