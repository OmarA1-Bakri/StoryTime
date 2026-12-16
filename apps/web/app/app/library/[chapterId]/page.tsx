import { auth } from "@clerk/nextjs/server";
import { Library } from "../library";
import "../library.css";

export const metadata = { title: "Private replay | StoryTime", referrer: "no-referrer" as const };

export default async function ChapterPage({ params }: { params: Promise<{ chapterId: string }> }) {
  const session = await auth();
  if (!session.userId || !session.sessionId) return session.redirectToSignIn();
  return <Library sessionId={session.sessionId} chapterId={(await params).chapterId} />;
}
