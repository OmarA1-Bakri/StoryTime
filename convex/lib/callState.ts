import { v, type Infer } from "convex/values";

export const callStatus = v.union(
  v.literal("CREATED"),
  v.literal("NOTIFYING"),
  v.literal("RINGING"),
  v.literal("ACCEPTED"),
  v.literal("JOINING"),
  v.literal("ADULT_LOBBY"),
  v.literal("ADULT_VERIFIED"),
  v.literal("HANDOFF_CONFIRMED"),
  v.literal("ACTIVE"),
  v.literal("RECONNECTING"),
  v.literal("ENDING"),
  v.literal("ENDED"),
  v.literal("DECLINED"),
  v.literal("MISSED"),
  v.literal("CANCELLED"),
  v.literal("EXPIRED"),
  v.literal("FAILED"),
);

type CallStatus = Infer<typeof callStatus>;

export function isAdultLobby(status: CallStatus): status is "ADULT_LOBBY" | "ADULT_VERIFIED" {
  return status === "ADULT_LOBBY" || status === "ADULT_VERIFIED";
}

export function isJoiningLobby(status: CallStatus) {
  return status === "JOINING" || isAdultLobby(status);
}

export const callCommand = v.union(
  v.literal("dispatch"),
  v.literal("deliver"),
  v.literal("accept"),
  v.literal("decline"),
  v.literal("cancel"),
  v.literal("expire"),
  v.literal("fail"),
);

export type CallCommand = Infer<typeof callCommand>;

type Transition =
  | { status: CallStatus; open: boolean; authorityChanged: boolean }
  | { code: "call_expired" | "call_deadline_pending" | "call_transition_invalid" };

export function decideCallTransition(
  state: { status: CallStatus; expiresAt: number },
  command: CallCommand,
  now: number,
): Transition {
  const { status, expiresAt } = state;
  const expired = now >= expiresAt;
  const close = (status: CallStatus) => ({ status, open: false, authorityChanged: true });
  const advance = (status: CallStatus, authorityChanged = false) => ({
    status,
    open: true,
    authorityChanged,
  });
  const awaitingAnswer = status === "CREATED" || status === "NOTIFYING" || status === "RINGING";

  switch (command) {
    case "expire":
      if (!awaitingAnswer) break;
      if (!expired) return { code: "call_deadline_pending" };
      if (status === "RINGING") return close("MISSED");
      return close(status === "NOTIFYING" ? "EXPIRED" : "FAILED");
    case "cancel":
    case "fail":
      if (
        awaitingAnswer ||
        status === "ACCEPTED" ||
        isJoiningLobby(status) ||
        status === "HANDOFF_CONFIRMED"
      ) {
        return close(command === "cancel" ? "CANCELLED" : "FAILED");
      }
      break;
    case "dispatch":
      if (status === "CREATED" && !expired) return advance("NOTIFYING");
      break;
    case "deliver":
      if (status === "NOTIFYING" && !expired) return advance("RINGING");
      break;
    case "accept":
      if (status === "RINGING" && !expired) return advance("ACCEPTED", true);
      break;
    case "decline":
      if (status === "RINGING" && !expired) return close("DECLINED");
      break;
  }
  if (awaitingAnswer && expired) return { code: "call_expired" };
  return { code: "call_transition_invalid" };
}
