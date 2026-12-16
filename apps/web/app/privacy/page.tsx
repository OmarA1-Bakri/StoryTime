import type { Metadata } from "next";
import Link from "next/link";
import { FamilyNotice } from "../FamilyNotice";

export const metadata: Metadata = {
  title: "Privacy | StoryTime",
  description:
    "How StoryTime uses family information and how adults can manage consent and replay access.",
};

export default function PrivacyPage() {
  return (
    <FamilyNotice
      title="Privacy"
      intro="This preview explains how StoryTime is designed to handle family information. The production privacy notice and final retention schedule are pending approval."
    >
      <section>
        <h2>What information StoryTime uses</h2>
        <p>
          Adult account details, family permissions, and consent records help StoryTime decide who
          can set up and join chapters. After guardian consent is verified, a child profile can
          include a display name, age band, avatar, and story preferences. StoryTime uses chapter
          audio and video, captions, and illustrations to make the private replay.
        </p>
      </section>
      <section>
        <h2>How StoryTime uses service providers</h2>
        <p>
          Service providers can help verify consent, connect calls, store replay media, transcribe
          submitted turns, and generate story text and art. StoryTime requires approved retention
          and private-output controls before sending real child data to AI providers. StoryTime
          prohibits using family content to train models. The production processor list is pending
          approval.
        </p>
        <p>
          See <Link href="/child-privacy">Child privacy</Link> for the difference between recording
          a chapter and submitting audio for transcription.
        </p>
      </section>
      <section aria-labelledby="family-controls">
        <h2 id="family-controls" tabIndex={-1}>
          Withdrawal, access, and deletion
        </h2>
        <ul>
          <li>
            A guardian can withdraw permission. Withdrawal blocks new calls, ends an active chapter,
            stops recording and new AI output, and starts the applicable data handling process.
          </li>
          <li>
            An authorized adult can request a copy of the data they’re allowed to access. A
            privacy-rights export does not require a paid plan.
          </li>
          <li>
            An authorized adult can request deletion. StoryTime blocks new access and further
            playback requests when deletion starts. It cannot recall media already delivered to a
            device. Removing stored copies takes time and may include confirming deletion or expiry
            with processors. StoryTime may keep a minimal audit record without family media or story
            content.
          </li>
        </ul>
      </section>
      <section>
        <h2>How long information is kept</h2>
        <p>
          Temporary recording tracks and finished replays serve different purposes and have separate
          retention rules. The final schedule for tracks, replays, backup copies, and audit records,
          along with the support contact for privacy requests, is pending approval.
        </p>
      </section>
    </FamilyNotice>
  );
}
