import type { Metadata } from "next";
import { FamilyNotice } from "../FamilyNotice";
import { FamilyControlsLink } from "../privacy/FamilyControlsLink";

export const metadata: Metadata = {
  title: "Child privacy | StoryTime",
  description: "How adults manage consent, recording, and private StoryTime replays for children.",
};

export default function ChildPrivacyPage() {
  return (
    <FamilyNotice
      title="Child privacy"
      intro="Adult-controlled consent, deletion, and private replay are part of StoryTime’s design. Children join a story with a trusted adult and have no account of their own."
    >
      <div className="family-notice-help">
        <h2>For kids who want help</h2>
        <p>
          Want the story or recording to stop? Tell the grown-up with you, “Please stop.” You can
          ask them who can watch the story later or ask them to help remove it.
        </p>
      </div>
      <section>
        <h2>Before a child joins</h2>
        <p>
          Signing in identifies the adult. StoryTime requires separate, verified permission from a
          parent or legal guardian before saving a named child profile or allowing a child to join.
          The nearby adult confirms who is on the call before handing over the device.
        </p>
      </section>
      <section>
        <h2>What gets recorded</h2>
        <p>
          The adults meet in an unrecorded lobby. Both must accept the recording notice for that
          chapter. Recording can begin after handoff, before story setup. Both adults are shown the
          recording status, and the child is told before recording starts.
        </p>
      </section>
      <section>
        <h2>What goes to AI</h2>
        <p>
          The chapter recording is used to make a private replay. Only the audio from a submitted
          story turn goes to speech-to-text. AI uses the text from that turn and limited story
          context to help create the next part and an illustration. StoryTime checks generated
          content before showing it to children.
        </p>
      </section>
      <section>
        <h2>Who can watch or remove a replay</h2>
        <p>
          StoryTime checks family permissions when someone watches a replay. A parent or guardian
          can withdraw consent. An adult with the right permissions can request deletion. Read more
          about{" "}
          <FamilyControlsLink source="child-privacy">withdrawal and deletion</FamilyControlsLink>.
        </p>
      </section>
    </FamilyNotice>
  );
}
