import { profileDeletionRequestPayloadSchema } from "@storytime/validators";
import { z } from "zod";

export const profileDeletionAction = "profileDeletion:request";
export const profileDeletionId = profileDeletionRequestPayloadSchema.shape.profileId;

export const profileDeletionStatusSchema = z
  .object({
    status: z.enum(["quarantined", "partial"]),
    updatedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
  })
  .strict();

const target = { profileId: profileDeletionId, familyId: profileDeletionId };
const profileOption = z
  .object({
    ...target,
    displayName: z.string().refine((name) => name.trim().length > 0),
    role: z.enum(["owner", "guardian"]),
  })
  .strict();
const receipt = profileDeletionStatusSchema.extend(target).strict();

export const profileDeletionOptionsSchema = z
  .object({ profiles: z.array(profileOption), receipts: z.array(receipt) })
  .strict()
  .refine(({ profiles, receipts }) => {
    const ids = [...profiles, ...receipts].map(({ profileId }) => profileId);
    return new Set(ids).size === ids.length;
  });

export type ProfileDeletionPayload = z.infer<typeof profileDeletionRequestPayloadSchema>;
export type ProfileDeletionOption = z.infer<typeof profileOption>;
export type ProfileDeletionReceipt = z.infer<typeof receipt>;
export type ProfileDeletionStatus = z.infer<typeof profileDeletionStatusSchema>;
export type ProfileDeletionOptions = z.infer<typeof profileDeletionOptionsSchema>;
export type ProfileDeletionFailure =
  | "account_changed"
  | "cancelled"
  | "denied"
  | "invalid"
  | "locked"
  | "rate_limited"
  | "recent_auth"
  | "unavailable"
  | "uncertain";
export type ProfileDeletionResult<T> =
  { ok: true; value: T } | { ok: false; reason: ProfileDeletionFailure };

export function profileDeletionEnabled(env: Readonly<Record<string, string | undefined>>) {
  return (
    (env.APP_ENV === "development" || env.APP_ENV === "test") &&
    env.STORYTIME_PROFILE_DELETION_POLICY === "synthetic_v1"
  );
}

export function distinguishingSuffix(id: string, ids: readonly string[]) {
  let length = Math.min(6, id.length);
  while (
    length < id.length &&
    ids.some((other) => other !== id && other.endsWith(id.slice(-length)))
  )
    length++;
  const suffix = id.slice(-length);
  return suffix === id ? suffix : "…" + suffix;
}
