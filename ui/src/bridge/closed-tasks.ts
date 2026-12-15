import { useSyncExternalStore } from "react";
import type { Message } from "./store";
import type { TaskId } from "./management";

/** Closed tasks kept for this session only (#348). Memory only: never written to disk, gone on reload or quit. */
export const CLOSED_LIMIT = 10;
/** The most UTF-8 text one kept chat may hold. */
export const CLOSED_CHAT_BYTES = 2 * 1024 * 1024;

export type ClosedMessage = Pick<Message, "id" | "role" | "text" | "incomplete" | "promptStatus" | "note">;
/** Where a row came from: a task closed this session, or a chat imported from a Claude Code / Codex file (#352). */
export type ClosedSource = "closed" | "imported-claude-code" | "imported-codex";
export type ClosedTask = {
  id: TaskId;
  source: ClosedSource;
  number: number;
  name: string | null;
  folder: string | null;
  closedAt: number;
  /** null: the chat was over the byte cap, so only the row is kept. */
  messages: ClosedMessage[] | null;
  /** Imported rows only: the desktop's handle for Refresh (the path itself never reaches the page). */
  importId?: number;
  /** Imported rows only: older messages were dropped to fit the byte cap. */
  truncated?: boolean;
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

export type ClosedInput = Omit<ClosedTask, "messages" | "closedAt" | "source" | "importId" | "truncated"> & { messages: readonly Message[]; closedAt?: number };

export type ClosedTasks = {
  subscribe: (listener: () => void) => () => void;
  getState: () => readonly ClosedTask[];
  /** Keeps the chat of a task that just closed; a task with no text is not kept. Newest first, oldest evicted. */
  add: (input: ClosedInput) => void;
  remove: (id: TaskId) => void;
  /** Keeps an imported chat as a row (same list, same cap). Returns its row id. */
  addImported: (input: ImportedInput) => TaskId;
  /** Replaces an imported row's messages in place (Refresh); the row keeps its place and time. */
  replaceImported: (id: TaskId, input: Pick<ImportedInput, "messages" | "truncated">) => void;
};

export type ImportedInput = { source: "claude-code" | "codex"; messages: readonly ClosedMessage[]; truncated: boolean; importId?: number; importedAt?: number };

export function createClosedTasks(): ClosedTasks {
  let list: readonly ClosedTask[] = [];
  let imports = 0;
  const listeners = new Set<() => void>();
  const set = (next: readonly ClosedTask[]) => { list = next; listeners.forEach((listener) => listener()); };
  return {
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getState: () => list,
    add: ({ messages, closedAt, ...row }) => {
      // An interrupted reply with no text stays (it says so); a task with no text at all is not kept.
      if (!messages.some((message) => message.text.trim() !== "")) return;
      const kept = messages.filter((message) => message.text.trim() !== "" || message.incomplete === true)
        .map(({ id, role, text, incomplete, promptStatus, note }): ClosedMessage => ({
          id, role, text, ...(incomplete === true && { incomplete }), ...(promptStatus && { promptStatus }), ...(note && { note }),
        }));
      const entry: ClosedTask = { ...row, source: "closed", closedAt: closedAt ?? Date.now(), messages: bytes(kept) > CLOSED_CHAT_BYTES ? null : kept };
      set([entry, ...list.filter((old) => old.id !== row.id)].slice(0, CLOSED_LIMIT));
    },
    addImported: ({ source, messages, truncated, importId, importedAt }) => {
      imports += 1;
      const id = `import-${imports}` as TaskId;
      const entry: ClosedTask = {
        id, source: source === "codex" ? "imported-codex" : "imported-claude-code", number: 0, name: null, folder: null,
        closedAt: importedAt ?? Date.now(), messages: messages.map(({ id: mid, role, text }): ClosedMessage => ({ id: mid, role, text })),
        truncated, ...(importId !== undefined && { importId }),
      };
      set([entry, ...list].slice(0, CLOSED_LIMIT));
      return id;
    },
    replaceImported: (id, { messages, truncated }) => {
      if (!list.some((row) => row.id === id && row.source !== "closed")) return;
      set(list.map((row) => row.id === id ? { ...row, truncated, messages: messages.map(({ id: mid, role, text }): ClosedMessage => ({ id: mid, role, text })) } : row));
    },
    remove: (id) => { if (list.some((row) => row.id === id)) set(list.filter((row) => row.id !== id)); },
  };
}

export function useClosedTasks(store: ClosedTasks): readonly ClosedTask[] {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
