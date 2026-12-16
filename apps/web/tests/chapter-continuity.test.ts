import { describe, expect, it, vi } from "vitest";

const { buildContinuity } = await vi.importActual<{
  buildContinuity: (choices: unknown) => { title: string; summary: string } | null;
}>("../../../convex/lib/chapterContinuity");

type Option = readonly [id: string, label: string];

const catalogues = [
  {
    title: "Moon Cat at the Cloud Garden",
    character: ["character-moon-cat", "Moon Cat"],
    setting: ["setting-cloud-garden", "Cloud Garden"],
    tone: ["tone-giggly", "Giggly and silly"],
    visualFormat: ["visual-format-picture-book", "Picture book"],
    problems: [
      ["problem-lost-stars", "The stars have gone missing", "The stars had gone missing."],
      ["problem-giggling-fog", "A giggling fog will not stop", "A giggling fog would not stop."],
      ["problem-broken-bridge", "The moon bridge is broken", "The moon bridge was broken."],
      ["problem-sleepy-sun", "The sun will not wake up", "The sun would not wake up."],
    ],
  },
  {
    title: "Star Cartographer at the Clockwork Forest",
    character: ["character-star-cartographer", "Star Cartographer"],
    setting: ["setting-clockwork-forest", "Clockwork Forest"],
    tone: ["tone-funny", "Funny and clever"],
    visualFormat: ["visual-format-storyboard", "Storyboard"],
    problems: [
      ["problem-stolen-moonlight", "Moonlight has been stolen", "The moonlight had been stolen."],
      [
        "problem-time-loop",
        "The same afternoon keeps repeating",
        "The same afternoon kept repeating.",
      ],
      [
        "problem-silent-orchestra",
        "The orchestra has lost its sound",
        "The orchestra had lost its sound.",
      ],
      ["problem-rogue-comet", "A rogue comet is coming", "A rogue comet was approaching."],
    ],
  },
  {
    title: "Ghost Cartographer at the Midnight Archive",
    character: ["character-ghost-cartographer", "Ghost Cartographer"],
    setting: ["setting-midnight-archive", "Midnight Archive"],
    tone: ["tone-wry", "Wry and adventurous"],
    visualFormat: ["visual-format-holographic", "Holographic maps"],
    problems: [
      [
        "problem-lost-compass",
        "The compass points to lost memories",
        "The compass pointed to lost memories.",
      ],
      ["problem-countdown", "A countdown no one understands", "A mysterious countdown had begun."],
      ["problem-rival-crew", "A rival crew claims the map", "A rival crew claimed the map."],
      [
        "problem-vanishing-constellation",
        "A constellation is vanishing",
        "A constellation was vanishing.",
      ],
    ],
  },
] as const;

function storedChoices(catalogue: (typeof catalogues)[number], problem: Option) {
  const options = {
    character: catalogue.character,
    setting: catalogue.setting,
    problem,
    tone: catalogue.tone,
    visualFormat: catalogue.visualFormat,
  };
  return Object.entries(options).map(([category, [optionId, label]], index) => ({
    category,
    optionId,
    label,
    role: index % 2 === 0 ? "child" : "remote",
    sequence: index + 1,
    decidedAt: 1_700_000_000_000 + index,
  }));
}

const valid = storedChoices(catalogues[0], ["problem-lost-stars", "The stars have gone missing"]);
const anotherBand = storedChoices(catalogues[1], [
  "problem-time-loop",
  "The same afternoon keeps repeating",
]);

describe("buildContinuity", () => {
  it.each(
    catalogues.flatMap((catalogue) =>
      catalogue.problems.map(([id, label, recap]) => ({
        id,
        recap,
        catalogue,
        choices: storedChoices(catalogue, [id, label]),
      })),
    ),
  )("builds bounded copy for $id", ({ choices, catalogue, recap }) => {
    const expected = {
      title: catalogue.title,
      summary: `The previous chapter followed ${catalogue.title}. ${recap}`,
    };
    expect(buildContinuity(choices)).toEqual(expected);
    expect(buildContinuity(structuredClone(choices))).toEqual(expected);
    expect(expected.title.length).toBeLessThanOrEqual(64);
    expect(expected.summary.length).toBeLessThanOrEqual(240);
  });

  it.each([
    ["absent choices", null],
    ["free text", "Synthetic transcript"],
    ["a projected seed", { character: "character-moon-cat" }],
    ["incomplete choices", valid.slice(0, 4)],
    ["extra choices", [...valid, valid[0]]],
    ["missing row", [null, ...valid.slice(1)]],
    ["reordered rows", [valid[1], valid[0], ...valid.slice(2)]],
    ["duplicate category", [valid[0], { ...valid[1], category: "character" }, ...valid.slice(2)]],
    ["incorrect actor", [{ ...valid[0], role: "remote" }, ...valid.slice(1)]],
    ["incorrect sequence", [{ ...valid[0], sequence: 2 }, ...valid.slice(1)]],
    ["invalid timestamp", [{ ...valid[0], decidedAt: Infinity }, ...valid.slice(1)]],
    ["unknown option", [{ ...valid[0], optionId: "character-custom" }, ...valid.slice(1)]],
    [
      "option from another category",
      [{ ...valid[1], category: "character", sequence: 1, role: "child" }, ...valid.slice(1)],
    ],
    ["mixed age bands", [valid[0], anotherBand[1], ...valid.slice(2)]],
    ["unsafe label", [{ ...valid[0], label: "Synthetic family name" }, ...valid.slice(1)]],
    ["mismatched approved label", [{ ...valid[0], label: "Tiny Dragon" }, ...valid.slice(1)]],
    [
      "unknown visual format",
      [...valid.slice(0, 4), { ...valid[4], optionId: "visual-format-custom" }],
    ],
    [
      "added model output",
      [{ ...valid[0], summary: "Synthetic model summary" }, ...valid.slice(1)],
    ],
  ])("rejects %s", (_name, choices) => {
    expect(buildContinuity(choices)).toBeNull();
  });
});
