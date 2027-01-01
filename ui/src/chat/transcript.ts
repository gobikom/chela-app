import type { Message } from "../bridge/store";

/** The messages that go into a saved chat: only what the person typed and what chela replied, never anything else about the task. */
export function transcriptMessages(messages: readonly Message[]): Message[] {
  return messages.filter((message) => message.text.trim() !== "");
}

/** True when the task has something to save. */
export function hasTranscript(messages: readonly Message[]): boolean {
  return transcriptMessages(messages).length > 0;
}

const two = (n: number) => String(n).padStart(2, "0");

/** `yyyy-mm-dd` in the person's own time zone. */
export function localDate(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** The web page's default file name; number 0 is an imported chat, which has no task number (as in `save_chat.rs`). The desktop (`save_chat.rs`) builds the same pattern with the UTC date, which can differ near midnight. */
export function chatFileName(number: number, date: Date): string {
  if (number === 0) return `chela-imported-${localDate(date)}.md`;
  return `chela-task-${number}-${localDate(date)}.md`;
}

/**
 * The Markdown for one task's chat. `name` is the title the chat shows (a given name or the cut first message, already checked) or null.
 * `assistant` labels the replies (the product an imported chat came from; default "chela"). Only user prompts and the reply text are included: no activity, approvals, errors, diagnostics, previews or helpers.
 */
export function buildTranscript(input: { number: number; name: string | null; messages: readonly Message[]; date: Date; assistant?: string }): string {
  const heading = input.name && input.name.trim() !== "" ? input.name.trim() : `Task ${input.number}`;
  const parts = [`# ${heading}`, `_Saved ${localDate(input.date)}_`];
  for (const message of transcriptMessages(input.messages)) {
    // An imported chat attached to a prompt is context, never saved: only a one-line note says it was there.
    const attached = message.note ? `\n\n_${message.note === "closed" ? "Earlier chat attached" : `Imported chat attached (${message.note === "codex" ? "Codex" : "Claude Code"})`}_` : "";
    // The note stands first and an open code block is closed, so a reply cut inside one swallows neither the note nor the next message.
    const cut = message.role === "assistant" && message.incomplete === true;
    const openFence = cut && (message.text.match(/^ {0,3}```/gm)?.length ?? 0) % 2 === 1;
    parts.push(`## ${message.role === "user" ? "You" : input.assistant ?? "chela"}\n\n${cut ? "_Reply may be incomplete._\n\n" : ""}${message.text.trim()}${openFence ? "\n```" : ""}${attached}`);
  }
  return `${parts.join("\n\n")}\n`;
}
