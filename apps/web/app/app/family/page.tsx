import type { Metadata } from "next";
import { auth } from "@clerk/nextjs/server";
import Link from "next/link";
import { FamilySetup } from "./family-setup";
import { clerkBackend, loadSetup } from "./convex";
import { invitationsEnabled } from "./invitation-model";
import { failure, privacyExportEnabled } from "./model";
import { profileDeletionEnabled } from "./profile-deletion-model";
import "./family.css";
import "./profile-deletion.css";

export const metadata: Metadata = { title: "Family setup | StoryTime" };

export default async function FamilyPage({
  searchParams,
}: {
  searchParams: Promise<{ family?: string | string[] }>;
}) {
  const session = await auth();
  if (!session.userId || !session.sessionId) return session.redirectToSignIn();
  const { family } = await searchParams;
  const requested = Array.isArray(family) ? "" : family;
  const snapshot = await clerkBackend(session.sessionId)
    .then((call) => loadSetup(call, requested))
    .catch(failure);

  return (
    <main className="family-setup" aria-labelledby="family-setup-title">
      <header className="family-setup-header">
        <Link href="/app" prefetch={false}>
          ← Adult workspace
        </Link>
        <h1 id="family-setup-title">Family setup</h1>
        <p>Set up a private family space and manage a child’s verified guardian consent.</p>
      </header>
      <FamilySetup
        key={session.sessionId}
        sessionId={session.sessionId}
        snapshot={snapshot}
        requestId={crypto.randomUUID()}
        canShowPrivacyExport={privacyExportEnabled(process.env)}
        canShowInvitations={invitationsEnabled(process.env)}
        canShowProfileDeletion={profileDeletionEnabled(process.env)}
      />
    </main>
  );
}
