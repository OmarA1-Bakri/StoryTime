const sessionPattern = /^[A-Za-z0-9_-]{1,256}$/;
const intentPattern = /^([A-Za-z0-9_-]{1,128})\.([0-9a-f-]{36})$/;
const requestPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type HandoffIntent = { callId: string; requestId: string };

export const childModePath = "/app/child-mode";
export const handoffEvent = "storytime:handoff";

export function handoffKey(sessionId: string) {
  if (!sessionPattern.test(sessionId)) throw new Error("Invalid browser session");
  return `storytime_handoff_${sessionId}`;
}

export function parseHandoff(value: string | undefined): HandoffIntent | null {
  const match = intentPattern.exec(value ?? "");
  if (!match || !requestPattern.test(match[2])) return null;
  return { callId: match[1], requestId: match[2] };
}

export function pendingHandoff(sessionId: string) {
  const prefix = `${handoffKey(sessionId)}=`;
  const cookie = document.cookie.split("; ").find((value) => value.startsWith(prefix));
  return parseHandoff(cookie?.slice(prefix.length));
}

export function handoffGeneration(sessionId: string) {
  try {
    return window.localStorage.getItem(handoffKey(sessionId));
  } catch {
    return null;
  }
}

function writeCookie(key: string, value: string, expire = false) {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${key}=${value}; Path=/; SameSite=Lax${secure}${expire ? "; Max-Age=0" : ""}`;
}

export function storeHandoff(sessionId: string, intent: HandoffIntent) {
  const key = handoffKey(sessionId);
  const value = `${intent.callId}.${intent.requestId}`;
  if (!parseHandoff(value)) throw new Error("Invalid handoff intent");
  writeCookie(key, value);
  try {
    if (pendingHandoff(sessionId)?.requestId !== intent.requestId) {
      throw new Error("Handoff could not be persisted");
    }
    // The cookie covers requests made before hydration. Storage only signals other open tabs.
    window.localStorage.setItem(key, value);
  } catch (error) {
    writeCookie(key, "", true);
    throw error;
  }
  window.dispatchEvent(new Event(handoffEvent));
}

export function clearHandoff(sessionId: string, intent: HandoffIntent) {
  if (pendingHandoff(sessionId)?.requestId !== intent.requestId) return;
  const key = handoffKey(sessionId);
  writeCookie(key, "", true);
  try {
    // Retain the changed generation so another tab can discard a read that started before handoff.
    window.localStorage.setItem(key, `resolved.${intent.requestId}`);
  } catch {
    // Requests still see the cleared cookie, even if browser storage has become unavailable.
  } finally {
    window.dispatchEvent(new Event(handoffEvent));
  }
}

export async function withHandoffLock<T>(
  sessionId: string,
  run: () => Promise<T>,
): Promise<T | undefined> {
  // Reconciliation can cancel an in-flight command. Serialize the sender and recovery across tabs.
  return navigator.locks.request(handoffKey(sessionId), { ifAvailable: true }, async (lock) =>
    lock ? run() : undefined,
  );
}
import type { ChildModeState } from "@storytime/validators";

type HandoffOutcome<T> =
  { state: "committed"; receipt: T | null } | { state: "cancelled" | "pending" | "busy" };

export async function submitBrowserHandoff<T>(
  sessionId: string,
  intent: HandoffIntent,
  commit: () => Promise<T>,
  reconcile: () => Promise<ChildModeState | null>,
  closeLobby: () => Promise<void>,
): Promise<HandoffOutcome<T>> {
  const outcome = await withHandoffLock<HandoffOutcome<T>>(sessionId, async () => {
    if (pendingHandoff(sessionId)) return { state: "busy" };
    storeHandoff(sessionId, intent);
    let receipt: T;
    try {
      receipt = await commit();
    } catch {
      const recovered = await reconcile().catch(() => null);
      if (recovered?.state === "adult") {
        clearHandoff(sessionId, intent);
        return { state: "cancelled" };
      }
      await closeLobby();
      if (recovered?.state !== "child") return { state: "pending" };
      clearHandoff(sessionId, intent);
      return { state: "committed", receipt: null };
    }
    await closeLobby();
    clearHandoff(sessionId, intent);
    return { state: "committed", receipt };
  });
  return outcome ?? { state: "busy" };
}
