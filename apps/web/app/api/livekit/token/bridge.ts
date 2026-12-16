import { isStrongServiceSecret, normalizeConvexSiteUrl } from "@storytime/validators";
import { z } from "zod";

/**
 * Server-to-server bridge for adult-lobby access.
 *
 * Authenticated public mutations resolve the current participant and authority; the separate
 * service boundary carries provider room evidence into Convex. The browser receives none of these
 * values and can never supply a room SID, identity, role or provider credential.
 */

const maxResponseBytes = 8 * 1024;
const requestTimeoutMs = 5_000;

const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const provisioningSchema = z
  .object({
    stage: z.enum(["provision", "bound"]),
    callId: opaqueId,
    role: z.enum(["remote", "nearby"]),
    roomName: opaqueId,
    roomSid: opaqueId.nullable(),
  })
  .strict();
const accessSchema = z
  .object({
    callId: opaqueId,
    role: z.enum(["remote", "nearby"]),
    roomName: opaqueId,
    roomSid: opaqueId,
    identity: z.string().regex(/^(?:remote|nearby)-[A-Za-z0-9_-]{1,300}$/),
    version: z.number().int().positive().safe(),
    authorityRevision: z.number().int().positive().safe(),
  })
  .strict();

const envelopeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.unknown() }),
  z.object({
    status: z.literal("error"),
    errorData: z
      .object({ code: z.string().max(128) })
      .optional()
      .catch(undefined),
  }),
]);

export type AdultLobbyProvisioning = z.infer<typeof provisioningSchema>;
export type AdultLobbyAccess = z.infer<typeof accessSchema>;

export type BridgeFailure = {
  ok: false;
  status: 403 | 409 | 503;
  code: string;
  // True only when the trusted boundary confirmed the transaction did not commit.
  definitive: boolean;
};

export type BridgeSuccess<T> = { ok: true; value: T };
export type BridgeResult<T> = BridgeSuccess<T> | BridgeFailure;

export type BridgeConfig = {
  convexUrl: string;
  convexSiteUrl: string;
  ingressSecret: string;
};

export function normalizeConvexCloudUrl(
  value: string | undefined,
  options: { allowLocal?: boolean } = {},
): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    const localAllowed =
      options.allowLocal === true &&
      url.protocol === "http:" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1");
    const hostedAllowed = url.protocol === "https:" && url.hostname.endsWith(".convex.cloud");
    if (
      (!localAllowed && !hostedAllowed) ||
      url.username ||
      url.password ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.search ||
      url.hash
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function readBridgeConfig(
  env: Record<string, string | undefined> = process.env,
): BridgeConfig | null {
  const convexUrl = normalizeConvexCloudUrl(env.NEXT_PUBLIC_CONVEX_URL, { allowLocal: true });
  const convexSiteUrl = normalizeConvexSiteUrl(env.CONVEX_SITE_URL, { allowLocal: true });
  if (!convexUrl || !convexSiteUrl || !isStrongServiceSecret(env.LIVEKIT_LOBBY_INGRESS_SECRET)) {
    return null;
  }
  return { convexUrl, convexSiteUrl, ingressSecret: env.LIVEKIT_LOBBY_INGRESS_SECRET };
}

function failure(
  status: BridgeFailure["status"],
  code: string,
  definitive: boolean,
): BridgeFailure {
  return { ok: false, status, code, definitive };
}

function mapConvexError(code: string | undefined): BridgeFailure {
  switch (code) {
    case "call_version_conflict":
    case "call_authority_changed":
    case "call_lobby_conflict":
      return failure(409, "media_authorization_conflict", true);
    case "calls_unavailable":
      return failure(503, "media_authorization_unavailable", false);
    default:
      // Authentication, participant, claim, consent, entitlement, deletion and closure denials.
      return failure(403, "media_authorization_denied", true);
  }
}

async function readBoundedText(response: Response): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      if (value === undefined) continue;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  }
}

async function runMutation<T>(
  config: BridgeConfig,
  token: string,
  path: string,
  args: Record<string, unknown>,
  schema: z.ZodType<T>,
  fetchImpl: typeof fetch,
): Promise<BridgeResult<T>> {
  let response: Response;
  try {
    response = await fetchImpl(`${config.convexUrl}/api/mutation`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch {
    return failure(503, "media_authorization_unavailable", false);
  }

  if (response.status === 401 || response.status === 403) {
    return failure(403, "media_authorization_denied", true);
  }
  const text = await readBoundedText(response);
  if (text === null) return failure(503, "media_authorization_unavailable", false);

  let envelope: z.infer<typeof envelopeSchema>;
  try {
    envelope = envelopeSchema.parse(JSON.parse(text));
  } catch {
    return failure(503, "media_authorization_unavailable", false);
  }
  if (envelope.status === "error") return mapConvexError(envelope.errorData?.code);
  if (!response.ok) return failure(503, "media_authorization_unavailable", false);

  const parsed = schema.safeParse(envelope.value);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : failure(503, "media_authorization_unavailable", false);
}

export function requestAdultLobbyProvisioning(input: {
  config: BridgeConfig;
  token: string;
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  fetchImpl?: typeof fetch;
}): Promise<BridgeResult<AdultLobbyProvisioning>> {
  return runMutation(
    input.config,
    input.token,
    "lobbyTransport:request",
    {
      callId: input.callId,
      expectedCallVersion: input.expectedCallVersion,
      expectedAuthorityRevision: input.expectedAuthorityRevision,
    },
    provisioningSchema,
    input.fetchImpl ?? fetch,
  );
}

export function authorizeAdultLobbyAccess(input: {
  config: BridgeConfig;
  token: string;
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  fetchImpl?: typeof fetch;
}): Promise<BridgeResult<AdultLobbyAccess>> {
  return runMutation(
    input.config,
    input.token,
    "lobbyTransport:authorize",
    {
      callId: input.callId,
      expectedCallVersion: input.expectedCallVersion,
      expectedAuthorityRevision: input.expectedAuthorityRevision,
    },
    accessSchema,
    input.fetchImpl ?? fetch,
  );
}

/** Binds the provider-confirmed room SID after the room exists. */
export async function bindAdultLobbyRoom(input: {
  config: BridgeConfig;
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  roomSid: string;
  fetchImpl?: typeof fetch;
}): Promise<BridgeResult<null>> {
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(
      `${input.config.convexSiteUrl}/internal/livekit-lobby-begin`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.config.ingressSecret}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          callId: input.callId,
          expectedCallVersion: input.expectedCallVersion,
          expectedAuthorityRevision: input.expectedAuthorityRevision,
          roomSid: input.roomSid,
        }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(requestTimeoutMs),
      },
    );
  } catch {
    return failure(503, "media_authorization_unavailable", false);
  }

  if (response.status === 204) return { ok: true, value: null };
  if (response.status === 400 || response.status === 409) {
    return failure(409, "media_authorization_conflict", true);
  }
  return failure(503, "media_authorization_unavailable", false);
}
