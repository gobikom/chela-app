import { useCallback, useRef } from "react";
import type { Message } from "../bridge/store";

/**
 * #518: when a chat holds several error cards of one reason, each card is told apart by the number of the reply it belongs to (its place among the
 * replies), so no two landmarks share a name. A reason that appears once keeps its plain name.
 */
export function replyNumbers(messages: readonly Message[]): Map<string, number> {
  const total = new Map<string, number>();
  for (const m of messages) if (m.failure) total.set(m.failure, (total.get(m.failure) ?? 0) + 1);
  const out = new Map<string, number>();
  let reply = 0;
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    reply += 1;
    if (m.failure && (total.get(m.failure) ?? 0) > 1) out.set(m.id, reply);
  }
  return out;
}

/**
 * The converter assistant-ui calls for each message, with the reply number in it. Its identity changes only when the numbering does: assistant-ui drops
 * its whole conversion cache when the converter changes, and \`messages\` is a new array on every streamed delta, so a converter rebuilt per delta would
 * re-convert every message of the chat each time. The numbering is read through a ref; the key (one string, "" when no card is numbered) is the dependency.
 */
export function useReplyConverter<T>(messages: readonly Message[], convert: (m: Message, replyNumber: number | null) => T): (m: Message) => T {
  const numbers = replyNumbers(messages);
  const latest = useRef(numbers);
  latest.current = numbers;
  const key = [...numbers].map(([id, n]) => `${id}:${n}`).join(";");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the numbering the callback reads through the ref
  return useCallback((m: Message) => convert(m, latest.current.get(m.id) ?? null), [key, convert]);
}
