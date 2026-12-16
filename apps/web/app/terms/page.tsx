import type { Metadata } from "next";
import Link from "next/link";
import { FamilyNotice } from "../FamilyNotice";

export const metadata: Metadata = {
  title: "Terms | StoryTime",
  description: "Preview information for adults about StoryTime participation and chapter notices.",
};

export default function TermsPage() {
  return (
    <FamilyNotice
      title="Terms"
      intro="StoryTime’s service terms are pending legal review. This preview explains what adults are asked to agree to before using family chapters."
    >
      <section>
        <h2>Who can set up a chapter</h2>
        <p>
          Adult accounts are for people authorized to manage or join a family’s stories. A parent or
          legal guardian gives separate permission for a child to participate. A trusted adult stays
          with the child and checks who is on the call before handing over the device.
        </p>
      </section>
      <section>
        <h2>What adults agree to before recording</h2>
        <p>
          Both adults accept a recording notice each time they start a chapter. The notice explains
          that StoryTime captures voices and video after handoff, uses submitted turns to help
          create the story, and stores the resulting replay privately. Reading these pages does not
          grant consent or accept recording for a chapter.
        </p>
      </section>
      <section>
        <h2>What you can try in the demo</h2>
        <p>
          The <Link href="/demo">sample story</Link> uses prepared examples. It can be explored
          without recording a call or sending a story turn to AI.
        </p>
      </section>
    </FamilyNotice>
  );
}
