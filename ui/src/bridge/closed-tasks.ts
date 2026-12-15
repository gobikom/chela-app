import { useSyncExternalStore } from "react";
import type { Message } from "./store";
import type { TaskId } from "./management";

/** Closed tasks kept for this session only (#348). Memory only: never written to disk, gone on reload or quit. */
export const CLOSED_LIMIT = 10;
/** The most UTF-8 text one kept chat may hold. */
export const CLOSED_CHAT_BYTES = 2 * 1024 * 1024;

export type ClosedMessage = Pick<Message, "id" | "role" | "text" | "incomplete" | "promptStatus">;
export type ClosedTask = {
  id: TaskId;
  number: number;
  name: string | null;
  folder: string | null;
  closedAt: number;
  /** null: the chat was over the byte cap, so only the row is kept. */
  messages: ClosedMessage[] | null;
};

const encoder = new TextEncoder();

function bytes(messages: readonly ClosedMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += encoder.encode(message.text).length;
    if (total > CLOSED_CHAT_BYTES) return total;
  }
  return total;
}

export type ClosedInput = Omit<ClosedTask, "messages" | "closedAt"> & { messages: readonly Message[]; closedAt?: number };

export type ClosedTasks = {
  subscribe: (listener: () => void) => () => void;
  getState: () => readonly ClosedTask[];
  /** Keeps the chat of a task that just closed; a task with no text is not kept. Newest first, oldest evicted. */
  add: (input: ClosedInput) => void;
  remove: (id: TaskId) => void;
};

export function createClosedTasks(): ClosedTasks {
  let list: readonly ClosedTask[] = [];
  const listeners = new Set<() => void>();
  const set = (next: readonly ClosedTask[]) => { list = next; listeners.forEach((listener) => listener()); };
  return {
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getState: () => list,
    add: ({ messages, closedAt, ...row }) => {
      // An interrupted reply with no text stays (it says so); a task with no text at all is not kept.
      if (!messages.some((message) => message.text.trim() !== "")) return;
      const kept = messages.filter((message) => message.text.trim() !== "" || message.incomplete === true)
        .map(({ id, role, text, incomplete, promptStatus }): ClosedMessage => ({
          id, role, text, ...(incomplete === true && { incomplete }), ...(promptStatus && { promptStatus }),
        }));
      const entry: ClosedTask = { ...row, closedAt: closedAt ?? Date.now(), messages: bytes(kept) > CLOSED_CHAT_BYTES ? null : kept };
      set([entry, ...list.filter((old) => old.id !== row.id)].slice(0, CLOSED_LIMIT));
    },
    remove: (id) => { if (list.some((row) => row.id === id)) set(list.filter((row) => row.id !== id)); },
  };
}

export function useClosedTasks(store: ClosedTasks): readonly ClosedTask[] {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
