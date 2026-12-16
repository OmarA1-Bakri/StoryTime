import { auth } from "@clerk/nextjs/server";
import { Library } from "./library";
import "./library.css";

export const metadata = { title: "Story library | StoryTime", referrer: "no-referrer" as const };

export default async function LibraryPage() {
  const session = await auth();
  if (!session.userId || !session.sessionId) return session.redirectToSignIn();
  return <Library sessionId={session.sessionId} />;
}
