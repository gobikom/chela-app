import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  clearHistory, dismissHistoryNotice, listHistory, newHistoryId, putHistory, removeHistory,
  type HistoryEntry, type HistoryNotice, type StoredChat, type StoredMessage,
} from "../bridge/chat-history";
import { fitsCap, type ClosedInput, type ClosedMessage, type ClosedTask, type ClosedTasks } from "../bridge/closed-tasks";
import type { ManagedTask, TaskId } from "../bridge/management";
import type { Message, TaskStore } from "../bridge/store";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { unsafeName } from "./drawable";

/**
 * Chat history between launches (#483). The desktop keeps Earlier chats and the chats of open tasks in a user-only folder on this
 * computer; this hook is the page's side of it. It saves when a task closes, at the end of each reply of an open task and when a chat
 * is imported, and it loads what is stored on launch and after a reload. Where the host does not keep history (plain web, a desktop
 * that does not offer it) nothing here does anything and the lists stay in memory, as before.
 * It never logs and never shows anything stored beyond the chats themselves (rule #21): every failure is one fixed line.
 */
type Mode = "pending" | "memory" | "kept" | "unavailable";

/** What Settings › About needs: whether history is kept, and Clear. */
export type ChatHistoryControl = { kept: boolean; clear: () => Promise<"cleared" | "failed"> };
export const ChatHistoryContext = createContext<ChatHistoryControl | null>(null);
export function useChatHistoryControl(): ChatHistoryControl | null {
  return useContext(ChatHistoryContext);
}

/** What Home shows about the history, as fixed lines. */
export type HistoryNotices = { setAside: boolean; notKept: boolean; unavailable: boolean; saveFailed: boolean };

type Meta = { number: number; name: string | null; folder: string | null };

const NAME_CHARS = 200;

function toStored(message: ClosedMessage | Message): StoredMessage {
  return {
    role: message.role, text: message.text,
    ...(message.incomplete === true && { incomplete: true as const }),
    ...(message.promptStatus && { promptStatus: message.promptStatus }),
    ...(message.note && { note: message.note }),
  };
}

function toMessage(message: StoredMessage, index: number): ClosedMessage {
  return {
    id: `h${index}`, role: message.role, text: message.text,
    ...(message.incomplete === true && { incomplete: true }),
    ...(message.promptStatus && { promptStatus: message.promptStatus }),
    ...(message.note && { note: message.note }),
  };
}

/** The rows the page lists: a stored chat comes back as a closed row (a task open at quit is read-only). */
function rowOf(chat: StoredChat): ClosedTask {
  return {
    id: `history-${chat.id}` as TaskId, source: chat.source, number: chat.number, name: chat.name, folder: chat.folder, closedAt: chat.closedAt,
    messages: chat.tooLong ? null : chat.messages.map(toMessage), historyId: chat.id,
    ...(chat.truncated && { truncated: true }),
    ...(chat.endedAtQuit && { endedAtQuit: true as const }),
  };
}

function build(fields: Omit<HistoryEntry, "version" | "tooLong" | "messages" | "name" | "folder"> & { name: string | null; folder: string | null; messages: StoredMessage[] | null }): HistoryEntry {
  const { messages, name, folder, ...rest } = fields;
  const fits = messages !== null && fitsCap(messages);
  return {
    version: 1, ...rest,
    // Only text the host would accept: a display name is clipped, a folder it would refuse is left out.
    name: name === null ? null : name.slice(0, NAME_CHARS),
    folder: folder === null || folder.length > 1000 || unsafeName(folder) ? null : folder,
    tooLong: !fits, messages: fits ? messages : [],
  };
}

/** Whether a message is worth keeping: text, or an interrupted reply (it says so). */
const keepable = (message: Message | ClosedMessage) => message.text.trim() !== "" || message.incomplete === true;

export function useChatHistory({ closedTasks, tasks, snapshotSeq, getMeta }: {
  closedTasks: ClosedTasks;
  tasks: readonly ManagedTask[];
  /** 0 until the first task snapshot: a stored open chat whose task is not listed is only closed once the list is known. */
  snapshotSeq: number;
  getMeta: (id: TaskId) => Meta | undefined;
}) {
  const [mode, setMode] = useState<Mode>("pending");
  const [hostNotice, setHostNotice] = useState<HistoryNotice>("none");
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const modeRef = useRef<Mode>("pending");
  // The gate opens once the list has resolved AND (where history is kept) the stored open chats are matched to the first task snapshot.
  // Nothing is written, and no chat id is assigned to an open task, before that.
  const gate = useRef<{ promise: Promise<void>; open: () => void; opened: boolean } | null>(null);
  if (gate.current === null) {
    const g = { opened: false, open: () => {}, promise: Promise.resolve() };
    g.promise = new Promise<void>((resolve) => { g.open = () => { g.opened = true; resolve(); }; });
    gate.current = g;
  }
  // The ONE write queue: latest entry per chat, written one at a time, in the order they were first queued.
  const queued = useRef(new Map<string, HistoryEntry>());
  const running = useRef(false);
  // The host's write generation as the page last saw it (list, clear). A write from before a Clear is dropped by the host.
  const generation = useRef(0);
  const clearing = useRef(false);
  // Stored chats of tasks that were open when the page loaded; their tasks are matched once the task list is known.
  const waiting = useRef<StoredChat[]>([]);
  const prefix = useRef(new Map<TaskId, StoredMessage[]>());
  const ids = useRef(new Map<TaskId, string>());
  // Chats that are closed (or removed or cleared): a late open-state save of one must not undo that.
  const finished = useRef(new Set<string>());
  // Removed chats: never written again, and never shown again if the list arrives late.
  const dead = useRef(new Set<string>());
  // Tasks that were closed: their watcher is gone and no later save may give them a new chat.
  const closedIds = useRef(new Set<TaskId>());
  const watched = useRef(new Map<TaskId, { store: TaskStore; off: () => void }>());
  const getMetaRef = useRef(getMeta);
  getMetaRef.current = getMeta;

  const rowFor = useCallback((historyId: string) => closedTasks.getState().find((row) => row.historyId === historyId), [closedTasks]);

  const settle = useCallback((entry: HistoryEntry, result: "saved" | "stale" | "not_saved") => {
    // Dropped on purpose (removed or cleared): not a failure, nothing to show.
    if (result === "stale") return;
    const row = rowFor(entry.id);
    if (row) closedTasks.markUnsaved(row.id, result === "not_saved");
    setFailed((now) => {
      if ((result === "not_saved") === now.has(entry.id)) return now;
      const next = new Set(now);
      if (result === "not_saved") next.add(entry.id); else next.delete(entry.id);
      return next;
    });
    // The final write of a closed chat has settled: its guard is no longer needed.
    if (entry.state === "closed" && !dead.current.has(entry.id)) finished.current.delete(entry.id);
  }, [closedTasks, rowFor]);

  const pump = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    await gate.current?.promise;
    for (let next = queued.current.entries().next(); !next.done; next = queued.current.entries().next()) {
      const [id, entry] = next.value;
      queued.current.delete(id);
      if (modeRef.current !== "kept") continue;
      // The wrapper answers instead of throwing; a throw anyway is a failed save, never a stuck queue.
      settle(entry, await putHistory(entry, generation.current).catch(() => "not_saved" as const));
    }
    running.current = false;
  }, [settle]);

  const persist = useCallback((entry: HistoryEntry) => {
    if (clearing.current || dead.current.has(entry.id)) return;
    if (entry.state === "open" && finished.current.has(entry.id)) return;
    queued.current.set(entry.id, entry);
    void pump();
  }, [pump]);

  // Loads the stored chats once: closed ones are rows at once; open ones wait for their tasks.
  useEffect(() => {
    let live = true;
    void listHistory().then((result) => {
      if (!live) return;
      if (result === null || result === "unavailable") {
        modeRef.current = result === null ? "memory" : "unavailable";
        setMode(modeRef.current);
        gate.current?.open();
        return;
      }
      modeRef.current = "kept";
      generation.current = result.generation;
      setHostNotice(result.notice);
      const stored = result.entries.filter((chat) => !dead.current.has(chat.id));
      closedTasks.load(stored.filter((chat) => chat.state === "closed").map(rowOf));
      waiting.current = stored.filter((chat) => chat.state === "open");
      setMode("kept");
    });
    return () => { live = false; };
  }, [closedTasks]);

  // The first task snapshot after the list: a stored open chat whose task is still listed keeps its messages as the start of that task's
  // chat; one whose task is gone is closed. Only then does the queue start.
  useEffect(() => {
    if (mode !== "kept" || snapshotSeq === 0 || gate.current?.opened) return;
    const stored = waiting.current;
    waiting.current = [];
    for (const chat of stored) {
      const task = tasks.find((open) => open.task === chat.task);
      if (task) {
        prefix.current.set(task.task, chat.messages);
        ids.current.set(task.task, chat.id);
        continue;
      }
      closedTasks.load([rowOf(chat)]);
      finished.current.add(chat.id);
      persist({ ...chat, state: "closed", task: null });
    }
    gate.current?.open();
  }, [mode, snapshotSeq, tasks, closedTasks, persist]);

  const saveOpen = useCallback((id: TaskId, messages: readonly Message[]) => {
    if (closedIds.current.has(id)) return;
    if (!gate.current?.opened) { void gate.current?.promise.then(() => saveOpen(id, messages)); return; }
    const meta = getMetaRef.current(id);
    if (!meta || modeRef.current === "memory") return;
    const stored = [...(prefix.current.get(id) ?? []), ...messages.filter(keepable).map(toStored)];
    if (!stored.some((message) => message.text.trim() !== "")) return;
    let historyId = ids.current.get(id);
    if (historyId === undefined) { historyId = newHistoryId(); ids.current.set(id, historyId); }
    persist(build({ id: historyId, source: "closed", state: "open", task: id, number: meta.number, name: meta.name, folder: meta.folder, closedAt: Date.now(), truncated: false, messages: stored }));
  }, [persist]);

  const watch = useCallback((id: TaskId, store: TaskStore) => {
    if (closedIds.current.has(id) || watched.current.get(id)?.store === store) return;
    watched.current.get(id)?.off();
    const off = store.subscribe((state, before) => {
      if (before.running && !state.running) saveOpen(id, state.messages);
    });
    watched.current.set(id, { store, off });
  }, [saveOpen]);
  useEffect(() => () => { watched.current.forEach(({ off }) => off()); watched.current.clear(); }, []);
  // A task that left the deck is no longer watched.
  useEffect(() => {
    const present = new Set(tasks.map((open) => open.task));
    for (const [id, { off }] of watched.current) if (!present.has(id)) { off(); watched.current.delete(id); }
  }, [tasks]);

  const closeNow = useCallback((input: ClosedInput) => {
    const before = prefix.current.get(input.id);
    const messages: Message[] = before ? [...before.map((message, i) => toMessage(message, i)), ...input.messages] : [...input.messages];
    const saved = ids.current.get(input.id);
    const historyId = saved ?? newHistoryId();
    prefix.current.delete(input.id);
    ids.current.delete(input.id);
    closedTasks.add({ ...input, messages, historyId });
    const row = rowFor(historyId);
    const here = modeRef.current === "kept" || modeRef.current === "pending";
    if (!row) {
      // Nothing worth keeping is left, but an open-state copy was saved earlier: it must not come back later as an ended chat.
      if (saved !== undefined && here) { queued.current.delete(saved); dead.current.add(saved); void removeHistory(saved); }
      return;
    }
    if (!here) return;
    finished.current.add(historyId);
    persist(build({ id: historyId, source: "closed", state: "closed", task: null, number: row.number, name: row.name, folder: row.folder, closedAt: row.closedAt, truncated: false, messages: row.messages?.map(toStored) ?? null }));
  }, [closedTasks, persist, rowFor]);

  const closeTask = useCallback((input: ClosedInput) => {
    closedIds.current.add(input.id);
    watched.current.get(input.id)?.off();
    watched.current.delete(input.id);
    // Before the stored open chats are matched, the prefix and the chat id of this task are not known yet.
    if (gate.current?.opened) closeNow(input); else void gate.current?.promise.then(() => closeNow(input));
  }, [closeNow]);

  /** Persists an imported row under its own chat id (a fresh import, or a Refresh of the same row). */
  const persistImported = useCallback((rowId: TaskId) => {
    const send = () => {
      const row = closedTasks.getState().find((entry) => entry.id === rowId);
      if (!row || modeRef.current === "memory") return;
      const historyId = row.historyId ?? newHistoryId();
      if (row.historyId === undefined) closedTasks.setHistoryId(rowId, historyId);
      finished.current.add(historyId);
      // The file path is never stored: a chat that comes back after a relaunch cannot be refreshed.
      persist(build({ id: historyId, source: row.source, state: "closed", task: null, number: 0, name: null, folder: null, closedAt: row.closedAt, truncated: row.truncated === true, messages: row.messages?.map(toStored) ?? null }));
    };
    if (gate.current?.opened) send(); else void gate.current?.promise.then(send);
  }, [closedTasks, persist]);

  /** Remove from list. In memory it is at once; with a stored copy it waits for the host and a failure keeps the row. */
  const remove = useCallback((row: ClosedTask): "ok" | Promise<"ok" | "failed"> => {
    const historyId = row.historyId;
    if (historyId === undefined || (modeRef.current !== "kept" && modeRef.current !== "pending")) { closedTasks.remove(row.id); return "ok"; }
    // Whatever is waiting to be written for it is dropped now, even while the list is still pending; the host refuses later writes of it.
    finished.current.add(historyId);
    dead.current.add(historyId);
    queued.current.delete(historyId);
    return (async () => {
      if (await removeHistory(historyId) === "failed") return "failed";
      closedTasks.remove(row.id);
      setFailed((now) => { if (!now.has(historyId)) return now; const next = new Set(now); next.delete(historyId); return next; });
      return "ok";
    })();
  }, [closedTasks]);

  const clear = useCallback(async (): Promise<"cleared" | "failed"> => {
    // No new write is queued while the host clears; those in flight are dropped by the host (old generation).
    clearing.current = true;
    queued.current.clear();
    try {
      const result = await clearHistory();
      if (result.generation !== undefined) generation.current = result.generation;
      if (!result.cleared) return "failed";
      closedTasks.clear();
      prefix.current.clear();
      ids.current.clear();
      waiting.current = [];
      setFailed(new Set());
      setHostNotice("none");
      return "cleared";
    } finally {
      clearing.current = false;
    }
  }, [closedTasks]);

  const dismiss = useCallback(() => { setHostNotice("none"); void dismissHistoryNotice(); }, []);

  const notices = useMemo<HistoryNotices>(() => ({
    setAside: hostNotice === "set_aside", notKept: hostNotice === "not_kept", unavailable: mode === "unavailable", saveFailed: failed.size > 0,
  }), [hostNotice, mode, failed]);
  const kept = mode === "kept";
  const control = useMemo<ChatHistoryControl>(() => ({ kept, clear }), [kept, clear]);
  return useMemo(() => ({ kept, notices, dismiss, remove, clear, closeTask, imported: persistImported, refreshed: persistImported, watch, control }), [kept, notices, dismiss, remove, clear, closeTask, persistImported, watch, control]);
}

const lines = (notices: HistoryNotices, t: (key: string) => string): { key: string; text: string; dismiss?: boolean }[] => [
  ...(notices.unavailable ? [{ key: "unavailable", text: t("history.unavailable") }] : []),
  ...(notices.saveFailed ? [{ key: "save_failed", text: t("history.save_failed") }] : []),
  ...(notices.setAside ? [{ key: "set_aside", text: t("history.set_aside"), dismiss: true }] : []),
  ...(notices.notKept ? [{ key: "not_kept", text: t("history.not_kept") }] : []),
];

/** The fixed lines above Earlier chats. Only the "set aside" one can be dismissed. The announcement is [`ChatHistoryStatus`]'s. */
export function ChatHistoryNotices({ notices, onDismiss }: { notices: HistoryNotices; onDismiss: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      {lines(notices, t).map((line) => (
        <Notice key={line.key} data-history-notice={line.key} className="flex-wrap"
          action={line.dismiss && <Button variant="secondary" size="sm" data-history-dismiss onClick={onDismiss}>{t("history.dismiss")}</Button>}>
          {line.text}
        </Notice>
      ))}
    </>
  );
}

/**
 * The announcement of those lines. Always mounted (a region that appears already filled is often not announced) and kept outside the
 * scrolling page: a screen-reader-only element is absolutely positioned, and inside the scrolled content it would stretch the shell.
 */
export function ChatHistoryStatus({ notices }: { notices: HistoryNotices }) {
  const { t } = useTranslation();
  return <p role="status" data-history-status className="sr-only">{lines(notices, t).map((line) => line.text).join(" ")}</p>;
}
