import { z } from "zod";
import { deviceSummarySchema, familySchema } from "../calls/model";

export const devicePageSize = 8;
export const cursorSchema = z.string().min(1).max(8192);
export const notificationsSchema = z
  .object({ version: z.number().int().safe().nonnegative(), storyReminders: z.boolean() })
  .strict();
export const creditsSchema = z
  .object({
    source: z.enum(["beta", "legacy"]),
    available: z.number().int().safe().nonnegative(),
    expiresAt: z.number().int().safe().nonnegative().max(8.64e15).nullable(),
  })
  .strict()
  .nullable();
export const devicePageSchema = z
  .object({
    page: z.array(deviceSummarySchema.strict()).max(devicePageSize),
    continueCursor: cursorSchema.or(z.literal("")),
    isDone: z.boolean(),
  })
  .refine(({ continueCursor, isDone }) => isDone || continueCursor.length > 0);

export type Failure =
  "account_changed" | "locked" | "denied" | "stale" | "unsupported" | "unavailable";
export type Result<T> = { ok: true; value: T } | { ok: false; reason: Failure };
export type ReadState<T> = Result<T> | null;
export type DevicePage = z.infer<typeof devicePageSchema>;
export type Notifications = z.infer<typeof notificationsSchema>;
export type Credits = z.infer<typeof creditsSchema>;
export type OwnedFamily = z.infer<typeof familySchema>;

export const unavailable = { ok: false, reason: "unavailable" } as const;

/** Keep duplicate activations out while a request is pending, and discard obsolete responses. */
export function settingsRequest(isCurrent: () => boolean) {
  let pending = false;
  return async <T>(
    request: () => Promise<Result<T>>,
    receive: (result: Result<T>) => void,
    setBusy: (busy: boolean) => void,
  ) => {
    if (pending || !isCurrent()) return;
    pending = true;
    setBusy(true);
    try {
      const result = await request().catch(() => unavailable);
      if (isCurrent()) receive(result);
    } finally {
      pending = false;
      if (isCurrent()) setBusy(false);
    }
  };
}

export async function signOutSettingsSession(
  sessionId: string,
  currentSession: () => string | null | undefined,
  signOut: (callback: () => void, options: { sessionId: string }) => Promise<void>,
  navigate: () => void,
): Promise<Result<null>> {
  if (currentSession() !== sessionId) return { ok: false, reason: "account_changed" };
  try {
    await signOut(
      () => {
        if (!currentSession()) navigate();
      },
      { sessionId },
    );
    return { ok: true, value: null };
  } catch {
    return unavailable;
  }
}
