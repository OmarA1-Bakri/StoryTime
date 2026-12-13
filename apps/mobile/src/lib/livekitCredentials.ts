export type LiveKitCredentials = {
  serverUrl: string;
  token: string;
  expiresInSeconds: number;
};

export type LiveKitCredentialRequest = {
  sessionId: string;
};

export type LiveKitCredentialFailureCode =
  | "missing_authentication"
  | "invalid_session"
  | "denied"
  | "not_found"
  | "media_authorization_unavailable"
  | "unverified_legacy_grant"
  | "malformed_response"
  | "network_error"
  | "configuration_error";

const failureMessages: Record<LiveKitCredentialFailureCode, string> = {
  missing_authentication: "Your sign-in has expired. Sign in again to join the story room.",
  invalid_session: "This story room link is invalid. Open the room again from your story session.",
  denied: "You do not have permission to join this story room.",
  not_found: "This story room could not be found.",
  media_authorization_unavailable: "Live room access is not available yet. Try again later.",
  unverified_legacy_grant: "Live room access could not be verified. Try again later.",
  malformed_response: "The story room returned an unexpected response. Try again.",
  network_error: "StoryTime cannot be reached right now. Check your connection and try again.",
  configuration_error: "Live room access is not set up in this build.",
};

export class LiveKitCredentialError extends Error {
  readonly code: LiveKitCredentialFailureCode;

  constructor(code: LiveKitCredentialFailureCode) {
    super(failureMessages[code]);
    this.name = "LiveKitCredentialError";
    this.code = code;
  }
}

const sessionIdPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const serverUrlPattern = /^wss?:\/\/\S+$/;

export function isStoryRoomSessionId(value: unknown): value is string {
  return typeof value === "string" && sessionIdPattern.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function isLiveKitCredentials(value: unknown): value is LiveKitCredentials {
  if (!isRecord(value)) return false;
  const { serverUrl, token, expiresInSeconds } = value;
  return (
    typeof serverUrl === "string" &&
    serverUrlPattern.test(serverUrl) &&
    typeof token === "string" &&
    token.length > 0 &&
    typeof expiresInSeconds === "number" &&
    Number.isFinite(expiresInSeconds) &&
    expiresInSeconds > 0
  );
}

function failureForStatus(status: number): LiveKitCredentialFailureCode {
  if (status === 400) return "invalid_session";
  if (status === 401) return "missing_authentication";
  if (status === 403) return "denied";
  if (status === 404) return "not_found";
  return "media_authorization_unavailable";
}

export async function fetchLiveKitCredentials(
  input: LiveKitCredentialRequest,
  sessionToken?: string | null,
  signal?: AbortSignal,
): Promise<never> {
  const sessionId = input.sessionId;
  if (!isStoryRoomSessionId(sessionId)) throw new LiveKitCredentialError("invalid_session");

  const token = sessionToken?.trim();
  if (!token) throw new LiveKitCredentialError("missing_authentication");

  const apiBaseUrl = process.env.EXPO_PUBLIC_STORYTIME_API_URL;
  if (!apiBaseUrl) throw new LiveKitCredentialError("configuration_error");

  let response: Response;
  try {
    response = await fetch(`${apiBaseUrl.replace(/\/$/, "")}/api/livekit/token`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ sessionId }),
      signal,
    });
  } catch {
    throw new LiveKitCredentialError("network_error");
  }

  if (!response.ok) throw new LiveKitCredentialError(failureForStatus(response.status));

  const body = await readJson(response);
  if (!isLiveKitCredentials(body)) throw new LiveKitCredentialError("malformed_response");
  throw new LiveKitCredentialError("unverified_legacy_grant");
}
