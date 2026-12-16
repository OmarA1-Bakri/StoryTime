"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

const scenes = [
  {
    id: "gate",
    label: "Protected gate",
    heading: "Before StoryTime can record",
    copy: "A trusted adult gives permission to record voice and video for a private family replay. See how families begin a story together.",
    action: "Continue to parent verification",
  },
  {
    id: "dashboard",
    label: "Adult dashboard",
    heading: "Dad is waiting for Rania",
    copy: "A nearby adult opens StoryTime and checks who’s calling. Children join with a trusted adult.",
    action: "Connect with Dad",
  },
  {
    id: "alert",
    label: "Adventure alert",
    heading: "Dad wants to start a story with Rania",
    copy: "Ready to open the sample invitation? A nearby adult decides when it’s time to join.",
    action: "Connect with Dad",
  },
  {
    id: "connect",
    label: "Adult connect",
    heading: "Adults connect first",
    copy: "The nearby adult checks that it’s Dad in the adult-only lobby. The lobby is unrecorded.",
    action: "Dad is visible",
  },
  {
    id: "handoff",
    label: "Child handoff",
    heading: "Dad is connected",
    copy: "In a real call, both adults accept recording before the nearby adult hands over to Rania.",
    action: "Start child-safe mode",
  },
  {
    id: "setup",
    label: "Dice setup",
    heading: "Roll the story dice",
    copy: "Pick five ingredients for your chapter.",
    action: "Lock story seed",
  },
  {
    id: "story",
    label: "Story room",
    heading: "The moon-cheese rocket starts to glow.",
    copy: "Take turns adding ideas to your story.",
    action: "Pass the story baton",
  },
  {
    id: "checkpoint",
    label: "Checkpoint",
    heading: "You’ve been adventuring for 15 minutes",
    copy: "At this sample checkpoint, an adult can keep telling the story or pause and open the sample chapter.",
    action: "Pause and save",
  },
  {
    id: "vault",
    label: "Replay vault",
    heading: "Story saved",
    copy: "The sample chapter is a three-page illustrated story. In a real family Vault, only approved family members can open a replay.",
    action: "Watch sample",
  },
] as const;

type SceneId = (typeof scenes)[number]["id"];
type Speaker = "Dad" | "Rania";

const choices = [
  { label: "Character", options: ["Space princess", "Rocket rabbit", "Tiny dragon"] },
  { label: "Setting", options: ["Moon garden", "Cloud castle", "Rainbow ring"] },
  { label: "Problem", options: ["Lost starlight", "Missing map", "Sleepy comet"] },
  { label: "Tone", options: ["Silly and brave", "Cozy and kind", "Mysterious"] },
  { label: "Visual", options: ["Warm storybook", "Candy colors", "Night sky"] },
];

const pageArt = ["story", "handoff", "vault"] as const;

const problemDetails: Record<string, { clue: string; ending: string }> = {
  "Lost starlight": {
    clue: "One little lantern had lost its light.",
    ending:
      "they tucked the star inside the lantern. Every flower opened and the moon glowed a little brighter.",
  },
  "Missing map": {
    clue: "A trail of silver footprints vanished behind a cloud.",
    ending:
      "they followed the silver footprints to a door in the clouds. The missing map was waiting inside.",
  },
  "Sleepy comet": {
    clue: "A little comet was yawning in the flowerbed.",
    ending:
      "they tucked the comet into a bed of clouds. Every flower closed its petals and the sky grew quiet.",
  },
};

const toneBeats: Record<string, string> = {
  "Silly and brave": "The rocket let out a cheesy burp, and Rania laughed and cheered it on.",
  "Cozy and kind":
    "Rania waved to the sleepy flowers as the rocket tucked them in with warm light.",
  Mysterious: "The rocket blinked twice, and a little light below blinked back.",
};

const visualWords: Record<string, string> = {
  "Warm storybook": "storybook",
  "Candy colors": "candy-bright",
  "Night sky": "starlit",
};

const sceneSymbols: Record<SceneId, string> = {
  gate: "",
  dashboard: "☁",
  alert: "✉",
  connect: "♡",
  handoff: "✦",
  setup: "⚄",
  story: "",
  checkpoint: "Ⅱ",
  vault: "✦",
};

export function StoryTimeDemo() {
  const [sceneIndex, setSceneIndex] = useState(0);
  const [baton, setBaton] = useState<Speaker>("Dad");
  const [seed, setSeed] = useState(() => choices.map(({ options }) => options[0]));
  const [invitationSnoozed, setInvitationSnoozed] = useState(false);
  const [continued, setContinued] = useState(false);
  const [sampleRemoved, setSampleRemoved] = useState(false);
  const [samplePage, setSamplePage] = useState<number | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const picker = useRef<HTMLDetailsElement>(null);
  const watchButton = useRef<HTMLButtonElement>(null);
  const focusTarget = useRef<"heading" | "watch" | null>(null);

  useEffect(() => {
    if (focusTarget.current === "heading") {
      heading.current?.focus();
    }
    if (focusTarget.current === "watch") {
      watchButton.current?.focus();
    }
    focusTarget.current = null;
  }, [sceneIndex, samplePage, sampleRemoved]);

  const scene = scenes[sceneIndex];
  const reading = samplePage !== null;
  const removed = scene.id === "vault" && sampleRemoved;
  const nextSpeaker = baton === "Dad" ? "Rania" : "Dad";
  const [character, setting, problem, tone, visual] = seed;
  const problemDetail = problemDetails[problem] ?? problemDetails["Lost starlight"];
  const toneBeat = toneBeats[tone] ?? toneBeats["Silly and brave"];
  const visualWord = visualWords[visual] ?? "storybook";
  const storyPrompt = `The ${character.toLowerCase()} is exploring the ${visualWord} ${setting.toLowerCase()}, on the trail of the ${problem.toLowerCase()}. Add ${tone.toLowerCase()} ideas and pass the baton.`;
  const vaultCopy = `The ${problem.toLowerCase()} is a three-page illustrated sample. In a real family Vault, only approved family members can open a replay.`;
  const samplePages = [
    `At moonrise, Rania and the ${character.toLowerCase()} found a ${visualWord} ${setting.toLowerCase()} full of sleepy flowers. ${problemDetail.clue}`,
    `Dad imagined a moon-cheese rocket. Rania and the ${character.toLowerCase()} sent it looping over the ${setting.toLowerCase()}. ${toneBeat}`,
    `Back in the ${setting.toLowerCase()}, ${problemDetail.ending}`,
  ];
  const storyText = continued ? "Continuing the sample chapter." : storyPrompt;
  const headingText = reading
    ? `The ${problem.toLowerCase()}`
    : removed
      ? "Sample removed"
      : scene.heading;

  function goTo(index: number) {
    if (picker.current) {
      picker.current.open = false;
    }
    if (index === sceneIndex && !reading) {
      heading.current?.focus();
      return;
    }
    focusTarget.current = "heading";
    setSamplePage(null);
    setSceneIndex(index);
  }

  function openPage(page: number) {
    if (page < 0 || page >= samplePages.length) return;
    focusTarget.current = "heading";
    setSamplePage(page);
  }

  function toggleSample() {
    focusTarget.current = sampleRemoved ? "watch" : "heading";
    setSampleRemoved(!sampleRemoved);
  }

  function primaryAction() {
    switch (scene.id) {
      case "dashboard":
        setInvitationSnoozed(false);
        break;
      case "story":
        setBaton(nextSpeaker);
        return;
      case "vault":
        if (sampleRemoved) {
          toggleSample();
        } else {
          openPage(0);
        }
        return;
    }
    goTo(sceneIndex + 1);
  }

  return (
    <main className="demoPage">
      <header className="demoHeader">
        <Link className="demoBrand" href="/" aria-label="StoryTime home">
          <Image src="/storytime/story-mark.svg" alt="" width={42} height={42} />
          StoryTime
        </Link>
        <Link className="demoPrivacy" href="/child-privacy">
          Child privacy
        </Link>
      </header>

      <div className="demoBook">
        <section className="demoScene" data-scene={scene.id} aria-labelledby="demo-scene-heading">
          <SceneArt scene={reading ? pageArt[samplePage] : scene.id} />

          <div className="demoPanel">
            <p className="demoStatus">
              <span aria-hidden="true">✦</span>
              <span>Sample adventure · No recording</span>
            </p>
            <h1 ref={heading} id="demo-scene-heading" tabIndex={-1}>
              {headingText}
            </h1>
            {reading ? (
              <>
                <p className="demoPageCount" role="status">
                  Page {samplePage + 1} of {samplePages.length}
                </p>
                <p className="demoCopy">{samplePages[samplePage]}</p>
                <div className="demoActions">
                  <button
                    type="button"
                    className="demoSecondary"
                    disabled={samplePage === 0}
                    onClick={() => openPage(samplePage - 1)}
                  >
                    Previous page
                  </button>
                  <button
                    type="button"
                    className="demoPrimary"
                    disabled={samplePage === samplePages.length - 1}
                    onClick={() => openPage(samplePage + 1)}
                  >
                    Next page
                  </button>
                  <button
                    type="button"
                    className="demoTextButton"
                    onClick={() => {
                      focusTarget.current = "watch";
                      setSamplePage(null);
                    }}
                  >
                    Close sample
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="demoCopy">
                  {removed
                    ? "The illustrated sample was removed from this demo’s Vault."
                    : scene.id === "story"
                      ? storyText
                      : scene.id === "vault"
                        ? vaultCopy
                        : scene.copy}
                </p>
                {scene.id === "dashboard" && invitationSnoozed && (
                  <p className="demoNotice" role="status">
                    Invitation snoozed for this demo.
                  </p>
                )}
                {scene.id === "setup" && (
                  <div className="demoChoices">
                    {choices.map(({ label, options }, index) => (
                      <label key={label}>
                        {label}
                        <select
                          value={seed[index]}
                          onChange={(event) => {
                            const value = event.currentTarget.value;
                            setSeed((current) =>
                              current.map((choice, item) => (item === index ? value : choice)),
                            );
                          }}
                        >
                          {options.map((option) => (
                            <option key={option}>{option}</option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                )}
                {scene.id === "story" && (
                  <div className="demoStoryDetails">
                    <p className="demoBaton" role="status">
                      <span aria-hidden="true">✦</span> {baton}’s turn
                    </p>
                    <details className="demoSeed">
                      <summary>Story seed</summary>
                      <p>{seed.join(" · ")}</p>
                    </details>
                  </div>
                )}

                <div className="demoActions">
                  <button
                    ref={scene.id === "vault" && !removed ? watchButton : undefined}
                    type="button"
                    className="demoPrimary"
                    onClick={primaryAction}
                  >
                    {removed ? "Restore sample" : scene.action}
                    <span aria-hidden="true"> →</span>
                  </button>
                  {scene.id === "alert" && (
                    <button
                      type="button"
                      className="demoSecondary"
                      onClick={() => {
                        setInvitationSnoozed(true);
                        goTo(sceneIndex - 1);
                      }}
                    >
                      Not now
                    </button>
                  )}
                  {scene.id === "story" && (
                    <button
                      type="button"
                      className="demoSecondary"
                      onClick={() => goTo(sceneIndex + 1)}
                    >
                      Adult checkpoint
                    </button>
                  )}
                  {(scene.id === "checkpoint" || (scene.id === "vault" && !removed)) && (
                    <button
                      type="button"
                      className="demoSecondary"
                      onClick={() => {
                        setContinued(true);
                        goTo(scenes.findIndex(({ id }) => id === "story"));
                      }}
                    >
                      {scene.id === "vault" ? "Continue story" : "Continue"}
                    </button>
                  )}
                  {scene.id === "vault" && !removed && (
                    <button type="button" className="demoTextButton" onClick={toggleSample}>
                      Remove sample
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </section>

        <nav className="demoNavigation" aria-label="Demo controls">
          <div className="demoControls">
            <button
              type="button"
              className="demoSecondary"
              onClick={() => goTo(sceneIndex - 1)}
              disabled={sceneIndex === 0}
            >
              <span aria-hidden="true">← </span>Back
            </button>
            <div className="demoProgress">
              <span>
                Scene {sceneIndex + 1} of {scenes.length}
              </span>
              <div
                className="demoMeter"
                role="progressbar"
                aria-label="Demo progress"
                aria-valuemin={1}
                aria-valuemax={scenes.length}
                aria-valuenow={sceneIndex + 1}
                aria-valuetext={`Scene ${sceneIndex + 1} of ${scenes.length}: ${scene.label}`}
              >
                {scenes.map(({ id }, index) => (
                  <span key={id} data-filled={index <= sceneIndex} />
                ))}
              </div>
            </div>
            <button
              type="button"
              className="demoSecondary"
              onClick={() => goTo(sceneIndex + 1)}
              disabled={sceneIndex === scenes.length - 1}
            >
              Next<span aria-hidden="true"> →</span>
            </button>
          </div>
          <details className="demoPicker" ref={picker}>
            <summary>Scenes</summary>
            <ul aria-label="Walkthrough steps">
              {scenes.map(({ id, label }, index) => (
                <li key={id}>
                  <button
                    type="button"
                    className="demoSecondary"
                    aria-current={id === scene.id ? "step" : undefined}
                    onClick={() => goTo(index)}
                  >
                    {label}
                  </button>
                </li>
              ))}
            </ul>
          </details>
        </nav>
      </div>
    </main>
  );
}

function SceneArt({ scene }: { scene: SceneId }) {
  if (scene === "gate" || scene === "story" || scene === "vault") {
    return (
      <div className="demoArt demoGarden" data-art={scene}>
        <Image
          src="/storytime/moon-garden.svg"
          alt="A rabbit astronaut flying over the moon garden"
          width={800}
          height={640}
          priority={scene === "gate"}
        />
      </div>
    );
  }

  return (
    <div className="demoArt demoOrbit" data-art={scene} aria-hidden="true">
      <span className="demoPlanet" />
      <span className="demoOrbitRing" />
      <span className="demoCloud demoCloudOne" />
      <span className="demoCloud demoCloudTwo" />
      <span className="demoSpark demoSparkOne">✦</span>
      <span className="demoSpark demoSparkTwo">✧</span>
      <span className="demoSpark demoSparkThree">✦</span>
      <Image className="demoRocket" src="/storytime/rocket.svg" alt="" width={128} height={128} />
      <span className="demoSceneSymbol">{sceneSymbols[scene]}</span>
    </div>
  );
}
