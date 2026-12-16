export * from "./access";
export * from "./childSlot";
export * from "./clerkIdentity";
export * from "./connectionHealth";
export * from "./consent";
export * from "./consentGrant";
export * from "./deliveryUsage";
export * from "./familyTenant";
export * from "./heartbeat";
export * from "./invitation";
export * from "./plan";
export * from "./planGate";
export * from "./processorDeletion";
export * from "./recentAuth";
export * from "./recording";
export * from "./recordingAcceptance";
export * from "./replayLifecycle";
export * from "./restrictedMode";
export * from "./schemas";
export * from "./sessionLifecycle";
export * from "./serviceBoundary";
export * from "./story";
export * from "./storyFlow";
export * from "./usage";
export * from "./usageEconomics";

export function assertNonEmptyString(value: string, fieldName: string): string {
  if (value.trim().length === 0) {
    throw new Error(`${fieldName} must not be empty`);
  }
  return value;
}
