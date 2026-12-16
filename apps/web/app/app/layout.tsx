import { auth } from "@clerk/nextjs/server";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { clerkCallBackend } from "./calls/convex";
import { ChildModeGate } from "./child-mode/gate";
import { handoffKey, parseHandoff } from "./child-mode/pending";
import { readAccountStatus } from "./preferences/account-deletion-actions";
import { AccountStatusGate } from "./preferences/account-status";
import "./calls/calls.css";
import "./child-mode/shell.css";
import "./preferences/preferences.css";

export default async function AuthenticatedLayout({ children }: { children: ReactNode }) {
  const session = await auth();
  if (!session.userId || !session.sessionId) return session.redirectToSignIn();

  const cookieStore = await cookies();
  const pending = parseHandoff(cookieStore.get(handoffKey(session.sessionId))?.value);
  const backend = await clerkCallBackend(session.sessionId).catch(() => null);
  const mode = (await backend?.sessionMode().catch(() => null)) ?? null;
  const checkAccount = process.env.APP_ENV === "development" || process.env.APP_ENV === "test";
  if (checkAccount && mode?.state === "adult" && !pending) {
    const status = await readAccountStatus(session.sessionId);
    return (
      <AccountStatusGate key={session.sessionId} sessionId={session.sessionId} initialMode={mode}>
        {status === "active" || status === "unsupported" ? children : null}
      </AccountStatusGate>
    );
  }
  return (
    <ChildModeGate key={session.sessionId} sessionId={session.sessionId} initialMode={mode}>
      {mode?.state === "adult" && !pending ? children : null}
    </ChildModeGate>
  );
}
