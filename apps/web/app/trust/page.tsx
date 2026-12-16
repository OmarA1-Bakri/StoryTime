import type { Metadata } from "next";
import Link from "next/link";
import { FamilyControlsLink } from "../privacy/FamilyControlsLink";
import "../family-notice.css";

export const metadata: Metadata = {
  title: "Trust and safety | StoryTime",
  description:
    "How trusted adults, recording permissions, story checks, and private replays are designed to protect StoryTime families.",
};

export default function TrustPage() {
  return (
    <main className="family-notice" aria-labelledby="trust-page-title">
      <div className="family-notice-frame">
        <header className="family-notice-header">
          <Link className="family-notice-brand" href="/">
            StoryTime
          </Link>
          <nav aria-label="Family notices">
            <Link href="/child-privacy">Child privacy</Link>
            <Link href="/privacy">Privacy</Link>
            <Link href="/terms">Terms</Link>
          </nav>
        </header>

        <article className="family-notice-article">
          <header className="family-notice-intro">
            <h1 id="trust-page-title">Trust and safety</h1>
            <p>How StoryTime is designed to keep family story calls and replays private.</p>
          </header>

          <div className="family-notice-copy">
            <section>
              <h2>Stories with trusted adults</h2>
              <p>
                Children have no accounts of their own. A trusted adult stays with the child and
                checks who is on the call before handing over the device. Calls are limited to
                adults approved by the family.
              </p>
            </section>

            <section>
              <h2>When recording can start</h2>
              <p>
                The adult lobby is unrecorded. A parent or legal guardian gives verified consent
                separately from signing in. The child is told about recording before it starts. The
                child’s camera and microphone can join the call only after StoryTime verifies that
                consent is in place, both adults have accepted the chapter’s recording notice, and
                the nearby adult has confirmed the handoff. Both adults see the current recording
                status, including if recording stops or fails.
              </p>
            </section>

            <section>
              <h2>What goes to AI</h2>
              <p>
                Recording a chapter makes a private replay possible. Only the audio from a submitted
                story turn goes to speech-to-text. StoryTime uses the words from that turn and
                limited story context to help create what happens next.
              </p>
              <p>
                StoryTime checks generated story text and illustrations before showing them. If a
                result fails a check or takes too long, a pre-reviewed scene or caption can help the
                family continue. The adults can also end the story.
              </p>
            </section>

            <section>
              <h2>Who can watch a replay</h2>
              <p>
                StoryTime checks family permissions each time a device requests replay media. A
                parent or guardian can withdraw consent, and an authorized adult can request
                deletion. See{" "}
                <FamilyControlsLink source="trust">withdrawal and deletion</FamilyControlsLink> for
                details.
              </p>
            </section>

            <section className="family-notice-help">
              <h2>Stop, get help, or report a concern</h2>
              <p>
                If you want the story or recording to stop, tell the grown-up with you or use the
                chapter’s stop or help controls. A stop request alerts both adults, stops recording
                and new story turns, and pauses or ends the chapter.
              </p>
              <p>
                Adults can go to <Link href="/support">Support</Link> for reporting guidance. When
                describing a concern, leave out children’s names, recordings, and story transcripts.
              </p>
            </section>
          </div>
        </article>
      </div>
    </main>
  );
}
