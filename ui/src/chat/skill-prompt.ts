import type { SkillList } from "../protocol";

/** `/name` at the very start, then nothing or whitespace and the rest. The name is not checked here: only a listed name counts. */
const SLASH = /^\/(\S+)(?:\s+([\s\S]*))?$/;

/**
 * What to send for the text of a message (#467 follow-up). A message that starts with `/name`, where `name` is exactly a skill
 * chela listed for this task, is a skill prompt: chela loads that skill for the turn and what follows `/name` is its arguments
 * (it may be empty). Anything else, including `/name` of a skill that is not listed, a different case or `/name` inside a
 * sentence, is plain text and goes as typed. The picker only puts `/name ` in the message box, so it takes this same path as
 * typing the name by hand.
 */
export function promptFor(text: string, list: SkillList | null): { text: string; skill?: string } {
  const match = SLASH.exec(text.trim());
  const name = match?.[1];
  if (name === undefined || !list?.items.some((item) => item.name === name)) return { text };
  return { text: (match?.[2] ?? "").trim(), skill: name };
}
