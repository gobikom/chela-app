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
