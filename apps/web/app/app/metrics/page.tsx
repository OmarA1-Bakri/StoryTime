import { auth } from "@clerk/nextjs/server";
import Link from "next/link";
import { MetricsDashboard } from "./dashboard";
import "./metrics.css";

export const metadata = {
  title: "Chapter activity | StoryTime",
  referrer: "no-referrer" as const,
};

export default async function MetricsPage() {
  const session = await auth();
  if (!session.userId || !session.sessionId) return session.redirectToSignIn();

  return (
    <main className="metrics-page" aria-labelledby="metrics-title">
      <div className="metrics-shell">
        <header className="metrics-hero">
          <Link href="/app" prefetch={false}>
            <span aria-hidden="true">← </span>Adult workspace
          </Link>
          <h1 id="metrics-title">Chapter activity</h1>
          <p>Review measured turn processing for chapters in your family space.</p>
        </header>
        <MetricsDashboard key={session.sessionId} sessionId={session.sessionId} />
      </div>
    </main>
  );
}
