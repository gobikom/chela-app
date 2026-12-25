import type { SkillList } from "../protocol";

/** `/name` at the very start, then nothing or whitespace and the rest. The name is not checked here: only a listed name counts. */
const SLASH = /^\/(\S+)(?:\s+([\s\S]*))?$/;

/**
 * What to send for the text of a message (#467 follow-up). A message that starts with `/name`, where `name` is exactly a skill
 * chela listed for this task, is a skill prompt: chela loads that skill for the turn and what follows `/name` is its arguments
 * (it may be empty). Anything else, including `/name` of a skill that is not listed, a different case or `/name` inside a
 * sentence, is plain text and goes as typed. The picker only puts `/name ` in the message box, so it takes this same path as
 * typing the name by hand.
 *
 * `supported`: this chela loads a skill named in a prompt's `skill` (chela >= 1.62.0, `task_info.skill_prompts`). An older one
 * (1.56 to 1.61 list skills but ignore the member) is sent the message as typed; nothing is mapped. The first message of a task
 * started from Home is always plain text: the task has no skill list yet and Home's box has no skill picker.
 */
export function promptFor(text: string, list: SkillList | null, supported: boolean): { text: string; skill?: string } {
  const match = SLASH.exec(text.trim());
  const name = match?.[1];
  if (!supported || name === undefined || !list?.items.some((item) => item.name === name)) return { text };
  return { text: (match?.[2] ?? "").trim(), skill: name };
}
