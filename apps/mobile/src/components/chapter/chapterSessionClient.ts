import type { useAuth } from "@clerk/expo";
import { ConvexHttpClient } from "convex/browser";

export function chapterSandboxEnabled() {
  const environment = process.env.EXPO_PUBLIC_APP_ENV ?? "development";
  return environment === "development" || environment === "test";
}

export async function chapterSessionClient(
  { getToken, sessionClaims }: Pick<ReturnType<typeof useAuth>, "getToken" | "sessionClaims">,
  signal: AbortSignal,
) {
  const url = process.env.EXPO_PUBLIC_CONVEX_URL;
  if (!url || !chapterSandboxEnabled() || signal.aborted) return null;
  const token = await getToken(sessionClaims?.aud === "convex" ? {} : { template: "convex" });
  if (!token || signal.aborted) return null;
  // A protected read always goes to the server, including after rejoining the same room.
  return new ConvexHttpClient(url, {
    auth: token,
    logger: false,
    fetch: (input, init) => fetch(input, { ...init, cache: "no-store", signal }),
  });
}
