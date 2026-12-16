import { childModeStateSchema } from "@storytime/validators";
import { NextResponse, type NextRequest } from "next/server";
import { childModePath, handoffKey, parseHandoff } from "../app/app/child-mode/pending";

type VerifiedSession = {
  userId: string | null;
  sessionId: string | null;
  sessionClaims: object | null;
  getToken: (options?: { template: string }) => Promise<string | null>;
};

const privateHeaders = { "cache-control": "private, no-store" };

function convexQueryUrl() {
  const url = new URL(process.env.NEXT_PUBLIC_CONVEX_URL ?? "");
  const local =
    url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    process.env.APP_ENV !== "production";
  if (
    (url.protocol !== "https:" && !local) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid Convex origin");
  }
  return new URL("/api/query", url);
}

async function canReadAdultPage(request: NextRequest, getSession: () => Promise<VerifiedSession>) {
  try {
    const session = await getSession();
    if (!session.userId || !session.sessionId) return false;
    // A browser marker can only narrow access while an in-flight handoff is resolved.
    if (parseHandoff(request.cookies.get(handoffKey(session.sessionId))?.value)) return false;

    const url = convexQueryUrl();
    const claims = session.sessionClaims;
    const audience = claims && "aud" in claims ? claims.aud : undefined;
    const token =
      audience === "convex" || (Array.isArray(audience) && audience.includes("convex"))
        ? await session.getToken()
        : await session.getToken({ template: "convex" });
    if (!token) return false;

    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "childMode:state", args: [{}], format: "convex_encoded_json" }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { status?: unknown; value?: unknown } | null;
    if (body?.status !== "success") return false;
    return childModeStateSchema.safeParse(body.value).data?.state === "adult";
  } catch {
    return false;
  }
}

export async function enforceChildModePageRequest(
  request: NextRequest,
  getSession: () => Promise<VerifiedSession>,
) {
  const { pathname } = request.nextUrl;
  if (
    (request.method !== "GET" && request.method !== "HEAD") ||
    !["/app", "/record-preview"].some(
      (root) => pathname === root || pathname.startsWith(`${root}/`),
    )
  ) {
    // Server Actions and API handlers enforce their own operation-specific authority.
    return;
  }

  if (
    pathname === childModePath ||
    pathname === `${childModePath}/` ||
    (await canReadAdultPage(request, getSession))
  ) {
    return NextResponse.next({ headers: privateHeaders });
  }

  return NextResponse.redirect(new URL(childModePath, request.url), {
    status: 307,
    headers: privateHeaders,
  });
}
