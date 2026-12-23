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
type Queue = { busy: boolean; next: HistoryEntry | null; idle: (() => void)[] };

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
  const ready = useRef<{ promise: Promise<void>; done: () => void } | null>(null);
  if (ready.current === null) {
    let done = () => {};
    ready.current = { promise: new Promise<void>((resolve) => { done = resolve; }), done };
  }
  const queues = useRef(new Map<string, Queue>());
  // Stored chats of tasks that were open when the page loaded; their tasks are matched once the task list is known.
  const waiting = useRef<StoredChat[]>([]);
  const prefix = useRef(new Map<TaskId, StoredMessage[]>());
  const ids = useRef(new Map<TaskId, string>());
  // Chats that are closed (or removed or cleared): a late open-state save of one must not undo that.
  const finished = useRef(new Set<string>());
  const watched = useRef(new Map<TaskId, { store: TaskStore; off: () => void }>());
  const getMetaRef = useRef(getMeta);
  getMetaRef.current = getMeta;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  const rowFor = useCallback((historyId: string) => closedTasks.getState().find((row) => row.historyId === historyId), [closedTasks]);

  const settle = useCallback((entry: HistoryEntry, result: "saved" | "removed" | "not_saved") => {
    if (result === "removed") return;
    const row = rowFor(entry.id);
    if (row) closedTasks.markUnsaved(row.id, result === "not_saved");
    setFailed((now) => {
      if ((result === "not_saved") === now.has(entry.id)) return now;
      const next = new Set(now);
      if (result === "not_saved") next.add(entry.id); else next.delete(entry.id);
      return next;
    });
  }, [closedTasks, rowFor]);

  // One save at a time per chat; one that arrives meanwhile replaces the one waiting (the newest is the whole chat).
  const pump = useCallback(async (id: string) => {
    const queue = queues.current.get(id);
    if (!queue || queue.busy) return;
    queue.busy = true;
    await ready.current?.promise;
    for (let entry = queue.next; entry; entry = queue.next) {
      queue.next = null;
      if (modeRef.current !== "kept") continue;
      // The wrapper answers instead of throwing; a throw anyway is a failed save, never a stuck queue.
      settle(entry, await putHistory(entry).catch(() => "not_saved" as const));
    }
    queue.busy = false;
    queue.idle.splice(0).forEach((resume) => resume());
  }, [settle]);

  const persist = useCallback((entry: HistoryEntry) => {
    if (entry.state === "open" && finished.current.has(entry.id)) return;
    const queue = queues.current.get(entry.id) ?? { busy: false, next: null, idle: [] };
    queues.current.set(entry.id, queue);
    queue.next = entry;
    void pump(entry.id);
  }, [pump]);

  const idle = useCallback((id?: string) => Promise.all([...queues.current.entries()]
    .filter(([key]) => id === undefined || key === id)
    .map(([, queue]) => new Promise<void>((resolve) => { if (queue.busy) queue.idle.push(resolve); else resolve(); }))).then(() => undefined), []);

  // Loads the stored chats once: closed ones are rows at once; open ones wait for their tasks.
  useEffect(() => {
    let live = true;
    void listHistory().then((result) => {
      if (!live) return;
      if (result === null || result === "unavailable") {
        modeRef.current = result === null ? "memory" : "unavailable";
        setMode(modeRef.current);
        ready.current?.done();
        return;
      }
      modeRef.current = "kept";
      setHostNotice(result.notice);
      closedTasks.load(result.entries.filter((chat) => chat.state === "closed").map(rowOf));
      waiting.current = result.entries.filter((chat) => chat.state === "open");
      setMode("kept");
      ready.current?.done();
    });
    return () => { live = false; };
  }, [closedTasks]);

  // A stored open chat whose task is still listed keeps its messages as the start of that task's chat; one whose task is gone is closed.
  useEffect(() => {
    if (mode !== "kept" || snapshotSeq === 0 || waiting.current.length === 0) return;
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
  }, [mode, snapshotSeq, tasks, closedTasks, persist]);

  const saveOpen = useCallback((id: TaskId, messages: readonly Message[]) => {
    const meta = getMetaRef.current(id);
    if (!meta || modeRef.current === "memory") return;
    const stored = [...(prefix.current.get(id) ?? []), ...messages.filter(keepable).map(toStored)];
    if (!stored.some((message) => message.text.trim() !== "")) return;
    let historyId = ids.current.get(id);
    if (historyId === undefined) { historyId = newHistoryId(); ids.current.set(id, historyId); }
    persist(build({ id: historyId, source: "closed", state: "open", task: id, number: meta.number, name: meta.name, folder: meta.folder, closedAt: Date.now(), truncated: false, messages: stored }));
  }, [persist]);

  const watch = useCallback((id: TaskId, store: TaskStore) => {
    if (watched.current.get(id)?.store === store) return;
    watched.current.get(id)?.off();
    const off = store.subscribe((state, before) => {
      if (before.running && !state.running) saveOpen(id, state.messages);
    });
    watched.current.set(id, { store, off });
  }, [saveOpen]);
  useEffect(() => () => { watched.current.forEach(({ off }) => off()); watched.current.clear(); }, []);

  const closeTask = useCallback((input: ClosedInput) => {
    const before = prefix.current.get(input.id);
    const messages: Message[] = before ? [...before.map((message, i) => toMessage(message, i)), ...input.messages] : [...input.messages];
    closedTasks.add({ ...input, messages });
    const row = closedTasks.getState().find((entry) => entry.id === input.id);
    const saved = ids.current.get(input.id);
    const historyId = saved ?? (row ? newHistoryId() : undefined);
    prefix.current.delete(input.id);
    ids.current.delete(input.id);
    // Nothing worth keeping is left, but an open-state copy was saved earlier: it must not come back later as an ended chat.
    if (!row && saved !== undefined && modeRef.current === "kept") { finished.current.add(saved); void idle(saved).then(() => removeHistory(saved)); return; }
    if (!row || historyId === undefined || modeRef.current === "memory") return;
    closedTasks.setHistoryId(row.id, historyId);
    finished.current.add(historyId);
    persist(build({ id: historyId, source: "closed", state: "closed", task: null, number: row.number, name: row.name, folder: row.folder, closedAt: row.closedAt, truncated: false, messages: row.messages?.map(toStored) ?? null }));
  }, [closedTasks, persist, idle]);

  const imported = useCallback((rowId: TaskId) => {
    const row = closedTasks.getState().find((entry) => entry.id === rowId);
    if (!row || modeRef.current === "memory") return;
    const historyId = newHistoryId();
    closedTasks.setHistoryId(rowId, historyId);
    finished.current.add(historyId);
    // The file path is never stored: a chat that comes back after a relaunch cannot be refreshed.
    persist(build({ id: historyId, source: row.source, state: "closed", task: null, number: 0, name: null, folder: null, closedAt: row.closedAt, truncated: row.truncated === true, messages: row.messages?.map(toStored) ?? null }));
  }, [closedTasks, persist]);

  /** Remove from list. In memory it is at once; with a stored copy it waits for the host and a failure keeps the row. */
  const remove = useCallback((row: ClosedTask): "ok" | Promise<"ok" | "failed"> => {
    const historyId = row.historyId;
    if (historyId === undefined || modeRef.current !== "kept") { closedTasks.remove(row.id); return "ok"; }
    finished.current.add(historyId);
    return (async () => {
      await idle(historyId);
      if (await removeHistory(historyId) === "failed") return "failed";
      closedTasks.remove(row.id);
      setFailed((now) => { if (!now.has(historyId)) return now; const next = new Set(now); next.delete(historyId); return next; });
      return "ok";
    })();
  }, [closedTasks, idle]);

  const clear = useCallback(async (): Promise<"cleared" | "failed"> => {
    await idle();
    if (await clearHistory() === "failed") return "failed";
    closedTasks.clear();
    prefix.current.clear();
    ids.current.clear();
    waiting.current = [];
    setFailed(new Set());
    setHostNotice("none");
    return "cleared";
  }, [closedTasks, idle]);

  const dismiss = useCallback(() => { setHostNotice("none"); void dismissHistoryNotice(); }, []);

  const notices = useMemo<HistoryNotices>(() => ({
    setAside: hostNotice === "set_aside", notKept: hostNotice === "not_kept", unavailable: mode === "unavailable", saveFailed: failed.size > 0,
  }), [hostNotice, mode, failed]);
  const kept = mode === "kept";
  const control = useMemo<ChatHistoryControl>(() => ({ kept, clear }), [kept, clear]);
  return useMemo(() => ({ kept, notices, dismiss, remove, clear, closeTask, imported, watch, control }), [kept, notices, dismiss, remove, clear, closeTask, imported, watch, control]);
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
