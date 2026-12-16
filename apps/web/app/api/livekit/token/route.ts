import { handleTokenRequest } from "./authorize";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Authenticated adult-lobby launch authorization. The handler is deliberately thin: it never reads
 * provider credentials, signs tokens, accepts a participant identity/role/room, or returns a denial
 * that discloses internal state.
 */
export async function POST(request: Request) {
  return handleTokenRequest(request);
}
