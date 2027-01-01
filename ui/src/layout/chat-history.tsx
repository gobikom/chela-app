import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  clearHistory, dismissHistoryNotice, dismissRestored, getHistory, labelHistory, listHistory, newHistoryId, putHistory, quitReady, removeHistory,
  type HistoryEntry, type HistoryNotice, type PagePart, type PutOutcome, type StoredMessage, type StoredSummary,
} from "../bridge/chat-history";
import { fitsCap, keptMessages, useClosedTasks, type ClosedInput, type ClosedMessage, type ClosedTask, type ClosedTasks } from "../bridge/closed-tasks";
import type { TaskId } from "../bridge/management";
import { Button } from "../ui/Button";
import { Notice } from "../ui/Notice";
import { TITLE_CHARS } from "../chat/import-chat";
import { unsafeName, unsafeTitle } from "./drawable";
import type { FoundBatch, FoundResult, ImportNotice, ImportProgress } from "./import-chat";

/**
 * Chat history between launches (#483). The desktop keeps Earlier chats in a user-only folder on this computer; this hook is the page's
 * side of it. A chat is saved when its task closes, when a chat is imported or refreshed, and at Quit (every open task is closed through the
 * normal close path first). A chat still open is also kept as it goes by the desktop (#488) and comes back as an Earlier chat if the app
 * closed before it could be saved: the page only learns which ones (`restored`) and tells the person once. Where the host does not keep history
 * (plain web, a desktop that does not offer it) nothing here does anything and the lists stay in memory, as before.
 * It never logs and never shows anything stored beyond the chats themselves (rule #21): every failure is one fixed line.
 */
type Mode = "pending" | "memory" | "kept" | "unavailable";

/** What Settings › About needs: whether history is kept, and Clear. */
export type ChatHistoryControl = { kept: boolean; clear: () => Promise<"cleared" | "failed"> };
export const ChatHistoryContext = createContext<ChatHistoryControl | null>(null);
export function useChatHistoryControl(): ChatHistoryControl | null {
  return useContext(ChatHistoryContext);
}

/** What Settings › Chat history needs to bring a chat in: start the file picker, whether one is running, and the last failure (a fixed kind, never a path). */
export type ChatImportControl = {
  importFile: () => void; busy: boolean; notice: ImportNotice;
  /**
   * Reads the ticked chats of a scan and keeps them, owned by the deck, not by the picker: a batch that finishes after the person went to another
   * screen is still kept. Never opens a chat (bulk import stays on the tab). Absent: no picker.
   */
  importFoundBatch?: (scan: number, ids: readonly number[]) => Promise<FoundBatch>;
  /** A batch is running (the picker may have been closed and opened again meanwhile). */
  batching?: boolean;
  /** How far the running import is (the deck owns it, so a reopened picker shows it too), and the way to stop it after the batch in flight. */
  progress?: ImportProgress;
  cancel?: () => void;
  /** How the last import ended, until a picker has shown it (#541): a picker opened mid-import or after it shows the result the one that started it could not. */
  result?: FoundResult | null;
  ackResult?: () => void;
  /** How many chats are kept now (closed tasks and imported chats), against `CLOSED_LIMIT`. */
  saved?: number;
  /** The first answer about the stored chats is in, so `saved` counts them all. Absent: nothing to wait for. */
  ready?: boolean;
};
export const ChatImportContext = createContext<ChatImportControl | null>(null);
export function useChatImportControl(): ChatImportControl | null {
  return useContext(ChatImportContext);
}

/** What Home shows about the history, as fixed lines. */
export type HistoryNotices = { setAside: boolean; notKept: boolean; unavailable: boolean; saveFailed: boolean; /** How many restored chats the Home banner lists now (#488); only the status announcement reads it. */ restored?: number };

const NAME_CHARS = 200;
/** The host's folder cap, in bytes (`folder::MAX_FOLDER`): an imported chat's folder is a whole path, so a long Thai path is over it well before 1,000 characters. */
const FOLDER_BYTES = 1024;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

function toStored(message: ClosedMessage): StoredMessage {
  return {
    role: message.role, text: message.text,
    ...(message.incomplete === true && { incomplete: true as const }),
    ...(message.promptStatus && { promptStatus: message.promptStatus }),
    // Only an imported chat's note is stored: the on-disk note kinds stay the ones older builds accept (a "closed" note would
    // make them set the whole chat aside as .bad). The live task shows "Earlier chat attached"; the saved chat has no note line (#509).
    ...(message.note && message.note !== "closed" && { note: message.note }),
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

/** The rows the page lists: a stored chat comes back as a closed row. */
function rowOf(chat: StoredSummary): ClosedTask {
  return {
    id: `history-${chat.id}` as TaskId, source: chat.source, number: chat.number, name: chat.name, folder: chat.folder, closedAt: chat.closedAt,
    // The list carries no text (#511): the messages come with `load` when the chat is opened.
    messages: chat.tooLong ? null : [], historyId: chat.id, ...(!chat.tooLong && { unloaded: true as const }),
    ...(chat.truncated && { truncated: true }),
    ...(chat.cut && { cut: true as const }),
    ...(chat.origin !== undefined && { origin: chat.origin }),
    // A chat too long to keep is not a restored one in the page's words (#547): its row and its view say only "too long to keep".
    ...(chat.recovered === true && !chat.tooLong && { recovered: true as const }),
    ...(chat.recovered === true && chat.tooLong && { recoveredTooLong: true as const }),
  };
}

function build(row: ClosedTask): HistoryEntry {
  const messages = row.messages?.map(toStored) ?? null;
  const fits = messages !== null && fitsCap(messages);
  const imported = row.source !== "closed";
  return {
    version: 1, id: row.historyId ?? "", source: row.source, number: imported ? 0 : row.number,
    // Only text the host would accept: a display name is clipped, a folder it would refuse is left out. An imported chat's file path is never stored.
    // An imported chat keeps its title (80 characters at most) and the work folder it was started in; never the path of the file it came from.
    name: row.name === null ? null : imported ? Array.from(row.name).slice(0, TITLE_CHARS).join("") : row.name.slice(0, NAME_CHARS),
    folder: row.folder === null || bytesOf(row.folder) > FOLDER_BYTES || unsafeName(row.folder) ? null : row.folder,
    closedAt: row.closedAt, truncated: row.truncated === true, tooLong: !fits, messages: fits ? messages : [],
    // Kept with an imported chat, so a Refresh re-put (and a re-scan) still knows where it came from.
    ...(imported && row.origin !== undefined && { origin: row.origin }),
  };
}

/** A task being closed: `whole` when the page has seen everything it said. */
export type TaskClose = ClosedInput & { inheritedTitle?: string | null; firstTitle?: string | null; nameReset?: boolean; whole?: boolean; unsurePromptIds?: string[] };
type Write = { entry: HistoryEntry; part?: PagePart };

/** Over what one chat may hold, the oldest messages go, never the whole text. */
function newest<T extends { text: string }>(messages: readonly T[]): readonly T[] {
  let from = 0;
  while (from < messages.length - 1 && !fitsCap(messages.slice(from))) from += 1;
  return messages.slice(from);
}

export function useChatHistory({ closedTasks }: { closedTasks: ClosedTasks }) {
  const [mode, setMode] = useState<Mode>("pending");
  const [hostNotice, setHostNotice] = useState<HistoryNotice>("none");
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  // The chats the desktop restored at this launch (#488) that the Home banner still lists, by history id.
  const [restoredIds, setRestoredIds] = useState<readonly string[]>([]);
  // How many there were when the list arrived: what the status line says for as long as any line is left, so opening one does not read the count out again.
  const [restoredAtLaunch, setRestoredAtLaunch] = useState(0);
  const rows = useClosedTasks(closedTasks);
  const restored = useMemo(() => rows.filter((row) => row.historyId !== undefined && restoredIds.includes(row.historyId)), [rows, restoredIds]);
  const labelled = useRef(new Map<string, string>());
  const modeRef = useRef<Mode>("pending");
  // Resolves once the list has answered: nothing is written before the page knows the host's generation.
  const listed = useRef<{ promise: Promise<void>; done: () => void } | null>(null);
  if (listed.current === null) {
    let done = () => {};
    listed.current = { promise: new Promise<void>((resolve) => { done = resolve; }), done };
  }
  // The ONE write queue: the latest entry per chat, written one at a time. An entry leaves it when it is written or dropped.
  const queued = useRef(new Map<string, Write>());
  const running = useRef(false);
  const waiters = useRef<(() => void)[]>([]);
  // The host's write generation as the page last saw it (list, clear). A write from before a Clear is dropped by the host.
  const generation = useRef(0);
  // While the host clears, the queue waits; it resumes with the generation the Clear returned.
  const clearing = useRef(false);

  const cleared = useRef(new Set<string>());

  const rowFor = useCallback((historyId: string) => closedTasks.getState().find((row) => row.historyId === historyId), [closedTasks]);

  const settle = useCallback((entry: HistoryEntry, result: PutOutcome, part?: PagePart) => {
    // Dropped on purpose (removed or cleared): not a failure, nothing to show.
    if (result === "stale") return;
    const row = rowFor(entry.id);
    if (typeof result === "object" && result.entry) {
      if (row || part?.promptIds.length === 0) closedTasks.replaceSaved({ ...rowOf(result.entry), ...(row && { id: row.id, bot: row.bot, explicitName: row.explicitName }) });
    } else if (row) {
      closedTasks.markUnsaved(row.id, result === "not_saved");
      if (result === "saved" && part) closedTasks.unload(row.id);
    }
    setFailed((now) => {
      if ((result === "not_saved") === now.has(entry.id)) return now;
      const next = new Set(now);
      if (result === "not_saved") next.add(entry.id); else next.delete(entry.id);
      return next;
    });
  }, [closedTasks, rowFor]);

  const pump = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    await listed.current?.promise;
    for (let next = queued.current.entries().next(); !next.done && !clearing.current; next = queued.current.entries().next()) {
      const [id, { entry, part }] = next.value;
      queued.current.delete(id);
      if (modeRef.current !== "kept") continue;
      // The wrapper answers instead of throwing; a throw anyway is a failed save, never a stuck queue.
      const sentIn = generation.current;
      const answer = part ? putHistory(entry, sentIn, part) : putHistory(entry, sentIn);
      const result = await answer.catch(() => "not_saved" as const);
      if (generation.current === sentIn) settle(entry, result, part);
    }
    running.current = false;
    if (queued.current.size === 0) waiters.current.splice(0).forEach((resume) => resume());
  }, [settle]);

  const persist = useCallback((entry: HistoryEntry, part?: PagePart) => {
    queued.current.set(entry.id, { entry, ...(part && { part }) });
    void pump();
  }, [pump]);

  /** Resolves when everything queued has been written or dropped (Quit waits on this). */
  const flush = useCallback(() => new Promise<void>((resolve) => {
    if (!running.current && queued.current.size === 0) { resolve(); return; }
    waiters.current.push(resolve);
    void pump();
  }), [pump]);

  // Loads the stored chats once: they come back as closed rows.
  useEffect(() => {
    let live = true;
    void listHistory().then((result) => {
      if (!live) return;
      if (result === null || result === "unavailable") {
        modeRef.current = result === null ? "memory" : "unavailable";
        setMode(modeRef.current);
        listed.current?.done();
        return;
      }
      modeRef.current = "kept";
      generation.current = result.generation;
      setHostNotice(result.notice);
      // A chat "too long to keep" is not counted or listed as restored (#547): it keeps its own notice inside the chat.
      const counted = (result.restored ?? []).filter((id) => result.entries.some((entry) => entry.id === id && !entry.tooLong));
      setRestoredIds(counted);
      setRestoredAtLaunch(counted.length);
      closedTasks.load(result.entries.map(rowOf));
      setMode("kept");
      listed.current?.done();
    });
    return () => { live = false; };
  }, [closedTasks]);

  /** Queues a row's chat for writing (where history is kept, or while that is still being found out). */
  const save = useCallback((row: ClosedTask | undefined, part?: PagePart) => {
    // A row that was only listed has no text here: it is already stored, and writing it would empty it. A part is added to what is stored.
    if (!row || (row.unloaded === true && !part) || (modeRef.current !== "kept" && modeRef.current !== "pending")) return;
    persist(build(row), part);
  }, [persist]);

  const closeTask = useCallback(({ inheritedTitle, firstTitle, nameReset, whole = true, unsurePromptIds = [], ...input }: TaskClose) => {
    if (closedTasks.getState().some((row) => row.id === input.id)) return;
    const historyId = input.historyId ?? newHistoryId();
    const old = rowFor(historyId);
    const display = nameReset ? firstTitle : input.name ?? (inheritedTitle === undefined ? old ? old.name : firstTitle : inheritedTitle);
    const name = display != null && !unsafeTitle(display) ? display : null;
    const said = keptMessages(input.messages.filter((m) => !m.id.startsWith("m-") || cleared.current.has(historyId)));
    const all = input.messages.some((m) => m.id.startsWith("m-")) ? input.messages : [...(old?.messages ?? []), ...input.messages];
    if (said.length > 0 || (nameReset && old && old.unloaded !== true)) {
      const shown = old ? newest(all) : all;
      if (old) closedTasks.remove(old.id);
      closedTasks.add({ ...input, historyId, name, ...(input.name !== null && !nameReset && { explicitName: input.name }), folder: input.folder ?? old?.folder ?? null,
        messages: shown, truncated: shown.length < all.length || old?.truncated, cut: old?.cut });
    }
    if (input.historyId === undefined) {
      save(rowFor(historyId));
      return;
    }
    const sent = newest(said);
    const entry = build({ ...input, historyId, name, source: "closed", messages: [...sent],
      truncated: sent.length < said.length || (cleared.current.has(historyId) && old?.truncated === true),
      closedAt: whole && said.length === 0 && old ? old.closedAt : input.closedAt ?? Date.now() });
    const promptIds = entry.messages.map((_, at) => sent[at]?.promptId ?? null);
    persist(entry, { whole, promptIds, ...(nameReset && { nameReset: true }), ...(unsurePromptIds.length > 0 && { unsurePromptIds }) });
  }, [closedTasks, rowFor, save, persist]);

  /** An imported row (its id came with it) or a refreshed one (same id): written again whole. */
  const persistImported = useCallback((rowId: TaskId) => {
    save(closedTasks.getState().find((row) => row.id === rowId));
  }, [closedTasks, save]);

  /** Remove from list. In memory it is at once; with a stored copy it waits for the host and a failure keeps the row. */
  const remove = useCallback((row: ClosedTask): "ok" | Promise<"ok" | "failed"> => {
    const historyId = row.historyId;
    if (historyId === undefined || (modeRef.current !== "kept" && modeRef.current !== "pending")) { closedTasks.remove(row.id); return "ok"; }
    // A write still waiting for this chat is dropped now; one already on its way is refused by the host once the Remove has reached it.
    queued.current.delete(historyId);
    return (async () => {
      // After the list: a stored copy that is still on its way must not come back after the row is gone.
      await listed.current?.promise;
      if (modeRef.current !== "kept") { closedTasks.remove(row.id); return "ok"; }
      if (await removeHistory(historyId) === "failed") return "failed";
      closedTasks.remove(row.id);
      setFailed((now) => { if (!now.has(historyId)) return now; const next = new Set(now); next.delete(historyId); return next; });
      return "ok";
    })();
  }, [closedTasks]);

  const clear = useCallback(async (): Promise<"cleared" | "failed"> => {
    // Clear targets the rows there are now. A chat closed while the host clears (Quit does that) is not one of them: its write waits in the
    // queue and goes out with the generation the Clear returns.
    const targeted = closedTasks.getState();
    clearing.current = true;
    try {
      const result = await clearHistory();
      if (result.generation !== undefined) generation.current = result.generation;
      if (!result.cleared) return "failed";
      for (const row of targeted) {
        if (row.historyId !== undefined) {
          cleared.current.add(row.historyId);
          queued.current.delete(row.historyId);
        }
        closedTasks.remove(row.id);
      }
      setFailed((now) => {
        const gone = new Set(targeted.flatMap((row) => row.historyId ?? []));
        const next = new Set([...now].filter((id) => !gone.has(id)));
        return next.size === now.size ? now : next;
      });
      setHostNotice("none");
      return "cleared";
    } finally {
      clearing.current = false;
      void pump();
    }
  }, [closedTasks, pump]);

  /** Reads a listed chat's messages from the host when it is opened (#511). */
  const load = useCallback(async (row: ClosedTask): Promise<"ok" | "failed"> => {
    if (row.historyId === undefined) return "failed";
    const chat = await getHistory(row.historyId).catch(() => "failed" as const);
    if (chat === "failed") return "failed";
    closedTasks.fill(row.id, chat.messages.map(toMessage));
    return "ok";
  }, [closedTasks]);

  const dismiss = useCallback(() => { setHostNotice("none"); void dismissHistoryNotice(); }, []);

  /** Hides the restored-chats banner for this launch, and tells the desktop so a reload does not bring it back. */
  const hideRestored = useCallback(() => { setRestoredIds([]); void dismissRestored(); }, []);
  /** The person opened one of the restored chats: its line leaves the banner. */
  const viewedRestored = useCallback((row: ClosedTask) => {
    const historyId = row.historyId;
    if (historyId === undefined) return;
    if (!restoredIds.includes(historyId)) return;
    // The desktop is told too, so a reload of the page does not bring the line back.
    void dismissRestored(historyId);
    setRestoredIds((now) => now.filter((id) => id !== historyId));
  }, [restoredIds]);

  /** Tells the desktop an open task's number and name, for its safety copy (#488). Only when they changed; best effort. */
  const label = useCallback((historyId: string, number: number, name: string | null) => {
    if (modeRef.current !== "kept" && modeRef.current !== "pending") return;
    const shown = name === null ? null : Array.from(name).slice(0, NAME_CHARS).join("");
    const key = JSON.stringify([number, shown]);
    if (labelled.current.get(historyId) === key) return;
    labelled.current.set(historyId, key);
    // After the first list, like every write: only then is it known that the desktop keeps history here at all.
    void listed.current?.promise.then(() => { if (modeRef.current === "kept") void labelHistory(historyId, number, shown); });
  }, []);

  /**
   * Quit: save the open chats as closed, wait for those writes, then tell the host. The host requests the children to
   * stop separately and bounds the wait; a write that fails here only means that chat is not kept.
   */
  const quit = useCallback(async (open: readonly TaskClose[]) => {
    for (const input of open) closeTask(input);
    await flush();
    await quitReady();
  }, [closeTask, flush]);

  const notices = useMemo<HistoryNotices>(() => ({
    setAside: hostNotice === "set_aside", notKept: hostNotice === "not_kept", unavailable: mode === "unavailable", saveFailed: failed.size > 0, restored: restored.length > 0 ? restoredAtLaunch : 0,
  }), [hostNotice, mode, failed, restored.length, restoredAtLaunch]);
  const importGeneration = useCallback(() => modeRef.current === "kept" && !clearing.current ? generation.current : undefined, []);
  const adoptImport = useCallback((entry: StoredSummary) => {
    closedTasks.load([rowOf(entry)]);
  }, [closedTasks]);

  const kept = mode === "kept";
  const control = useMemo<ChatHistoryControl>(() => ({ kept, clear }), [kept, clear]);
  const ready = mode !== "pending";
  return useMemo(() => ({ kept, ready, load, notices, dismiss, remove, clear, closeTask, importGeneration, adoptImport, imported: persistImported, refreshed: persistImported, quit, control, restored, startOnHome: restoredAtLaunch > 0, hideRestored, viewedRestored, label }), [kept, ready, load, notices, dismiss, remove, clear, closeTask, importGeneration, adoptImport, persistImported, quit, control, restored, restoredAtLaunch, hideRestored, viewedRestored, label]);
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
  // The Home banner for restored chats (#488) is announced here too, never by a region of its own that would appear already filled.
  const restored = notices.restored ?? 0;
  const spoken = [...lines(notices, t).map((line) => line.text), ...(restored > 0 ? [t("recover.banner_title", { count: restored })] : [])];
  return <p role="status" data-history-status className="sr-only">{spoken.join(" ")}</p>;
}
