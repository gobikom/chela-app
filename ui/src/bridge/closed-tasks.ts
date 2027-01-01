import { useSyncExternalStore } from "react";
import type { StoredPromptStatus } from "./chat-history";
import type { Message } from "./store";
import type { TaskId } from "./management";

/**
 * Closed tasks and imported chats (#348, #352). Memory, plus the desktop's user-only history store where the host offers it (#483):
 * the rows then come back after a reload or a relaunch. This module only holds the list; `layout/chat-history.tsx` does the saving.
 */
export const CLOSED_LIMIT = 50;
/** The most UTF-8 text one kept chat may hold. */
export const CLOSED_CHAT_BYTES = 2 * 1024 * 1024;

export type ClosedMessage = Pick<Message, "id" | "promptId" | "role" | "text" | "incomplete" | "note"> & { promptStatus?: StoredPromptStatus };
/**
 * How a saved chat marks a message that was never written. The stored chat refuses fields and values it does not know, so
 * it is said with two it has, in a pair nothing else makes on a message of the person's (only a reply is `incomplete`).
 * Older builds open the chat.
 */
export const NEVER_SENT = { incomplete: true, promptStatus: "pending" } as const;
type PromptMark = Pick<Message, "role" | "incomplete" | "promptStatus">;
export const neverSent = (m: PromptMark): boolean =>
  m.role === "user" && m.incomplete === NEVER_SENT.incomplete && m.promptStatus === NEVER_SENT.promptStatus;

/** Interpret a saved prompt without changing its receipt status. No new receipt can arrive for it. */
export function savedPromptNotice(message: PromptMark): "never-sent" | "unknown" | null {
  if (neverSent(message)) return "never-sent";
  return message.promptStatus === "pending" || message.promptStatus === "unknown" ? "unknown" : null;
}
/** Where a row came from: a task closed this session, or a chat imported from a Claude Code / Codex file (#352). */
export type ClosedSource = "closed" | "imported-claude-code" | "imported-codex";
export type ClosedTask = {
  id: TaskId;
  source: ClosedSource;
  number: number;
  name: string | null;
  /** Only known for a close on this page. Disk history's name may instead be a display title. */
  explicitName?: string;
  folder: string | null;
  /** Bot label available while this page remembers the closed task; not part of the stored entry. */
  bot?: string | null;
  closedAt: number;
  /** null: the chat was over the byte cap, so only the row is kept. */
  messages: ClosedMessage[] | null;
  /** The row came from the desktop's list, which carries no text (#511): `messages` is empty until the chat is opened and `fill` loads it. */
  unloaded?: true;
  /** Imported rows only: the desktop's handle for Refresh (the path itself never reaches the page). */
  importId?: number;
  /** Imported rows found by the desktop scan (#492): the session id of the source chat (a uuid, not a path), so a re-scan can mark it imported. */
  origin?: string;
  /** Imported rows only: older messages were dropped to fit the byte cap. */
  truncated?: boolean;
  /** The newest part was too long to keep: messages are missing at the end. */
  cut?: true;
  /** The id of this chat in the desktop's history store (#483); none while it is only in memory. */
  historyId?: string;
  /** The desktop could not write this chat; it stays in memory until the app closes (#483). */
  unsaved?: true;
  /** Kept from the safety copy of a chat that was still open when the app closed (#488): the row and the chat say so. */
  recovered?: true;
  /** A restored chat that was too long to keep: it is not shown as a restored chat, only says why it is empty. */
  recoveredTooLong?: true;
};

const encoder = new TextEncoder();

/** The messages a closed chat keeps, as it keeps them. */
export function keptMessages(messages: readonly Message[]): ClosedMessage[] {
  return messages.filter((message) => message.text.trim() !== "" || message.incomplete === true)
    .map(({ id, promptId, role, text, incomplete, promptStatus, note }): ClosedMessage => ({
      id, role, text, ...(promptId && { promptId }), ...(incomplete === true && { incomplete }),
      // Only an authoritative final disposition can make a previously held prompt "not sent".
      ...(promptStatus === "held" ? { promptStatus: "unknown" as const } : promptStatus && { promptStatus }), ...(note && { note }),
    }));
}

/** Whether a chat's text is within the byte cap, so the whole chat can be kept. */
export function fitsCap(messages: readonly { text: string }[]): boolean {
  return bytes(messages) <= CLOSED_CHAT_BYTES;
}

function bytes(messages: readonly { text: string }[]): number {
  let total = 0;
  for (const message of messages) {
    total += encoder.encode(message.text).length;
    if (total > CLOSED_CHAT_BYTES) return total;
  }
  return total;
}

export type ClosedInput = Omit<ClosedTask, "messages" | "closedAt" | "source" | "importId" | "origin" | "unsaved" | "unloaded" | "recovered" | "recoveredTooLong"> & { messages: readonly Message[]; closedAt?: number };

export type ClosedTasks = {
  subscribe: (listener: () => void) => () => void;
  getState: () => readonly ClosedTask[];
  /** Keeps the chat of a task that just closed; a task with no text is not kept. Newest first, oldest evicted. */
  add: (input: ClosedInput) => void;
  replaceSaved: (row: ClosedTask) => void;
  remove: (id: TaskId) => void;
  /** Keeps an imported chat as a row (same list, same cap). Returns its row id. */
  addImported: (input: ImportedInput) => TaskId;
  /** Replaces an imported row's messages in place (Refresh); the row keeps its place and time. */
  replaceImported: (id: TaskId, input: Pick<ImportedInput, "messages" | "truncated">) => void;
  /** Adds rows read from the history store (#483): merged with the rows of this session, same order and cap as the host's. */
  load: (rows: readonly ClosedTask[]) => void;
  /** Gives a listed row its messages once the host has read the chat (#511). A row that is gone or already loaded is left alone. */
  fill: (id: TaskId, messages: readonly ClosedMessage[]) => void;
  /** Drops a row's messages so the host's copy, which is the whole chat, is read when it is opened. */
  unload: (id: TaskId) => void;
  /** Ties a row to its stored chat. */
  setHistoryId: (id: TaskId, historyId: string) => void;
  /** Marks a row the desktop could not save (or clears the mark once it could). */
  markUnsaved: (id: TaskId, on: boolean) => void;
};

export type ImportedInput = { historyId?: string; /** The chat's title and its own work folder (null: none), kept as the row's `name` and `folder`. */ name?: string | null; folder?: string | null; source: "claude-code" | "codex"; messages: readonly ClosedMessage[]; truncated: boolean; importId?: number; origin?: string; importedAt?: number };

/** The host's order: newest first, ties by id (so the page and the store always agree on which chat is the oldest). */
function newestFirst(a: ClosedTask, b: ClosedTask): number {
  const key = (row: ClosedTask) => row.historyId ?? row.id;
  return b.closedAt - a.closedAt || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
}

export function createClosedTasks(protectedIds: () => ReadonlySet<string> = () => new Set()): ClosedTasks {
  const cap = (rows: ClosedTask[]) => {
    const held = protectedIds();
    return rows.sort(newestFirst).filter((row, at) => at < CLOSED_LIMIT || (row.historyId !== undefined && held.has(row.historyId)));
  };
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
      const kept = keptMessages(messages);
      const entry: ClosedTask = { ...row, source: "closed", closedAt: closedAt ?? Date.now(), messages: bytes(kept) > CLOSED_CHAT_BYTES ? null : kept };
      set(cap([entry, ...list.filter((old) => old.id !== row.id)]));
    },
    addImported: ({ historyId, source, messages, truncated, importId, origin, importedAt, name, folder }) => {
      imports += 1;
      const id = `import-${imports}` as TaskId;
      const entry: ClosedTask = {
        id, source: source === "codex" ? "imported-codex" : "imported-claude-code", number: 0, name: name ?? null, folder: folder ?? null,
        closedAt: importedAt ?? Date.now(), messages: messages.map(({ id: mid, role, text }): ClosedMessage => ({ id: mid, role, text })),
        truncated, ...(importId !== undefined && { importId }), ...(origin !== undefined && { origin }), ...(historyId !== undefined && { historyId }),
      };
      set(cap([entry, ...list]));
      return id;
    },
    replaceImported: (id, { messages, truncated }) => {
      if (!list.some((row) => row.id === id && row.source !== "closed")) return;
      set(list.map((row) => {
        if (row.id !== id) return row;
        const next: ClosedTask = { ...row, truncated, messages: messages.map(({ id: mid, role, text }): ClosedMessage => ({ id: mid, role, text })) };
        delete next.unloaded;
        return next;
      }));
    },
    fill: (id, messages) => {
      if (!list.some((row) => row.id === id && row.unloaded === true)) return;
      set(list.map((row) => {
        if (row.id !== id) return row;
        const next: ClosedTask = { ...row, messages: [...messages] };
        delete next.unloaded;
        return next;
      }));
    },
    unload: (id) => {
      if (list.some((row) => row.id === id && row.messages !== null)) set(list.map((row) => row.id === id && row.messages !== null ? { ...row, messages: [], unloaded: true } : row));
    },
    replaceSaved: (row) => set(cap([row, ...list.filter((old) => old.historyId !== row.historyId)])),
    remove: (id) => { if (list.some((row) => row.id === id)) set(list.filter((row) => row.id !== id)); },
    load: (rows) => {
      // A row already here (kept this session before the list came back) wins over its stored copy.
      const known = new Set(list.map((row) => row.historyId).filter((id) => id !== undefined));
      const fresh = rows.filter((row) => row.historyId === undefined || !known.has(row.historyId));
      if (fresh.length === 0) return;
      set(cap([...list, ...fresh]));
    },
    setHistoryId: (id, historyId) => {
      if (list.some((row) => row.id === id && row.historyId !== historyId)) set(list.map((row) => row.id === id ? { ...row, historyId } : row));
    },
    markUnsaved: (id, on) => {
      if (list.some((row) => row.id === id && (row.unsaved === true) !== on)) {
        set(list.map((row) => {
          if (row.id !== id) return row;
          const next: ClosedTask = { ...row };
          if (on) next.unsaved = true; else delete next.unsaved;
          return next;
        }));
      }
    },
  };
}

export function useClosedTasks(store: ClosedTasks): readonly ClosedTask[] {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
