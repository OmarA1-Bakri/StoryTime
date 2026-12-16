import type { Metadata } from "next";
import { auth } from "@clerk/nextjs/server";
import Link from "next/link";
import { CallsWorkspace } from "./calls-workspace";
import "./calls.css";

export const metadata: Metadata = { title: "Foreground calls | StoryTime" };

export default async function CallsPage() {
  const session = await auth();
  if (!session.userId || !session.sessionId) return session.redirectToSignIn();

  return (
    <main className="calls-page" aria-label="Foreground calls">
      <header className="calls-header">
        <Link className="calls-brand" href="/app" prefetch={false}>
          <span aria-hidden="true">ST</span>
          Adult workspace
        </Link>
        <Link className="calls-header-link" href="/app/family" prefetch={false}>
          Family setup <span aria-hidden="true">→</span>
        </Link>
      </header>
      <div className="calls-shell">
        <CallsWorkspace key={session.sessionId} sessionId={session.sessionId} />
      </div>
    </main>
  );
}
