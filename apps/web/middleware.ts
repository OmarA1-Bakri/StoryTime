import { clerkMiddleware } from "@clerk/nextjs/server";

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

export default clerkMiddleware(async (auth, request) => {
  if (isLiveKitTokenPath(request.nextUrl.pathname)) {
    const { userId } = await auth();
    if (!userId) return unauthorizedResponse();
  }

  await auth.protect();
});

export const config = {
  matcher: ["/app/:path*", "/record-preview/:path*", "/api/livekit/:path*"],
};
