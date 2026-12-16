// Describe the starting problem without asserting any events from the chapter.
const problemRecaps = new Map([
  ["problem-lost-stars", "The stars had gone missing."],
  ["problem-giggling-fog", "A giggling fog would not stop."],
  ["problem-broken-bridge", "The moon bridge was broken."],
  ["problem-sleepy-sun", "The sun would not wake up."],
  ["problem-stolen-moonlight", "The moonlight had been stolen."],
  ["problem-time-loop", "The same afternoon kept repeating."],
  ["problem-silent-orchestra", "The orchestra had lost its sound."],
  ["problem-rogue-comet", "A rogue comet was approaching."],
  ["problem-lost-compass", "The compass pointed to lost memories."],
  ["problem-countdown", "A mysterious countdown had begun."],
  ["problem-rival-crew", "A rival crew claimed the map."],
  ["problem-vanishing-constellation", "A constellation was vanishing."],
]);

/** Render copy only after resolving the seed from the approved catalogue. */
export function renderChapterRecap(options: {
  character: { label: string };
  setting: { label: string };
  problem: { id: string };
}): { title: string; summary: string } | null {
  const problem = problemRecaps.get(options.problem.id);
  if (!problem || !options.character.label.trim() || !options.setting.label.trim()) return null;

  const title = `${options.character.label} at the ${options.setting.label}`;
  const summary = `The previous chapter followed ${title}. ${problem}`;
  return title.length <= 64 && summary.length <= 240 ? { title, summary } : null;
}
