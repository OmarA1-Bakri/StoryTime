import { readReverificationConfig } from "./config";
import { issueMobileReverificationProof } from "./issuer";
import { clientWindowLimit, consumeRateLimit, rateLimitKey } from "./rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 8 * 1024;

const safeHeaders = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  vary: "authorization",
};

function errorResponse(status: number, error: string, extraHeaders: Record<string, string> = {}) {
  return Response.json({ error }, { status, headers: { ...safeHeaders, ...extraHeaders } });
}

function successResponse(recentAuthProof: string) {
  return Response.json({ recentAuthProof }, { status: 200, headers: safeHeaders });
}

function isJsonContentType(value: string | null): boolean {
  if (value === null) return false;
  return /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(value.trim());
}

/**
 * Bearer-only mobile endpoint. Web server actions call the server-only helper directly instead of
 * presenting an ambient cookie to a public route. Requests without an Origin header are accepted
 * for native clients; a present Origin must be the request's own origin, and cross-site fetch
 * metadata is rejected even when the browser omits Origin.
 */
function hasTrustedOrigin(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return false;

  const origin = request.headers.get("origin");
  if (origin === null) return true;
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function readBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const match = /^Bearer ([A-Za-z0-9._~+/=-]{1,8192})$/i.exec(header);
  return match?.[1] ?? null;
}

function clientAddress(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  if (first) return first;
  return request.headers.get("x-real-ip")?.trim() || "unknown";
}

async function readBoundedBody(request: Request): Promise<string | null> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      bytes += value.byteLength;
      if (bytes > maxBodyBytes) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  const configResult = readReverificationConfig(process.env);
  if (!configResult.ok) {
    return configResult.code === "reverification_disabled"
      ? errorResponse(404, "not_found")
      : errorResponse(503, "reverification_unavailable");
  }

  if (!hasTrustedOrigin(request)) return errorResponse(403, "origin_rejected");
  if (!isJsonContentType(request.headers.get("content-type"))) {
    return errorResponse(415, "unsupported_media_type");
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBodyBytes) {
      return errorResponse(413, "payload_too_large");
    }
  }

  const nowMs = Date.now();
  const clientLimit = consumeRateLimit(
    rateLimitKey("client", clientAddress(request)),
    clientWindowLimit,
    nowMs,
  );
  if (!clientLimit.allowed) {
    return errorResponse(429, "rate_limited", {
      "retry-after": String(clientLimit.retryAfterSeconds),
    });
  }

  const bodyText = await readBoundedBody(request);
  if (bodyText === null) return errorResponse(413, "payload_too_large");

  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return errorResponse(400, "invalid_json");
  }

  const token = readBearerToken(request);
  if (token === null) return errorResponse(401, "recent_authentication_required");

  const result = await issueMobileReverificationProof({
    command: body,
    bearerToken: token,
    nowMs,
  });
  if (result.ok) return successResponse(result.recentAuthProof);

  switch (result.code) {
    case "invalid_request":
      return errorResponse(400, "invalid_request");
    case "recent_authentication_required":
      return errorResponse(401, "recent_authentication_required");
    case "rate_limited":
      return errorResponse(429, "rate_limited", {
        "retry-after": String(result.retryAfterSeconds ?? 60),
      });
    case "reverification_disabled":
      return errorResponse(404, "not_found");
    case "reverification_unavailable":
      return errorResponse(503, "reverification_unavailable");
  }
}
