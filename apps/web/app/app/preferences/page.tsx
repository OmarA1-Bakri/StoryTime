import { auth } from "@clerk/nextjs/server";
import type { Metadata } from "next";
import { privacyExportEnabled } from "../family/model";
import { Preferences } from "./preferences";
import "./preferences.css";

export const metadata: Metadata = { title: "Preferences | StoryTime" };

export default async function PreferencesPage() {
  const session = await auth();
  if (!session.userId || !session.sessionId) return session.redirectToSignIn();
  return (
    <Preferences
      key={session.sessionId}
      sessionId={session.sessionId}
      privacyExportAvailable={privacyExportEnabled(process.env)}
    />
  );
}
