import { clerkMiddleware } from "@clerk/nextjs/server";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { enforceChildModePageRequest } from "./lib/childModeRequest";

const liveKitTokenPath = "/api/livekit/token";

function isLiveKitTokenPath(pathname: string) {
  return pathname === liveKitTokenPath || pathname === `${liveKitTokenPath}/`;
}

/**
 * Mirrors the token route's denial contract so an unauthenticated API request
 * cannot be converted into a sign-in redirect or masked 404 by auth.protect().
 * Clerk verifies the session; this middleware never parses tokens itself.
 */
function unauthorizedResponse() {
  return Response.json(
    { error: "unauthorized" },
    { status: 401, headers: { "cache-control": "no-store" } },
  );
}

export default function middleware(request: NextRequest, event: NextFetchEvent) {
  if (
    !process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?.trim() ||
    !process.env.CLERK_SECRET_KEY?.trim()
  ) {
    if (
      request.nextUrl.pathname.startsWith("/api/") ||
      (request.method !== "GET" && request.method !== "HEAD")
    ) {
      return unauthorizedResponse();
    }

    return NextResponse.redirect(new URL("/sign-in", request.url), {
      status: 307,
      headers: { "cache-control": "no-store" },
    });
  }

  return clerkMiddleware(async (auth, protectedRequest) => {
    if (isLiveKitTokenPath(protectedRequest.nextUrl.pathname)) {
      const { userId } = await auth();
      if (!userId) return unauthorizedResponse();
    }

    await auth.protect();
    return enforceChildModePageRequest(protectedRequest, () => auth());
  })(request, event);
}

export const config = {
  matcher: ["/app/:path*", "/record-preview/:path*", "/api/livekit/:path*"],
};
