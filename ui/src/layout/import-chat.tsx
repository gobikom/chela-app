import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedTask, ClosedTasks } from "../bridge/closed-tasks";
import { historySummary, newHistoryId, type StoredSummary } from "../bridge/chat-history";
import type { TaskId } from "../bridge/management";
import { IMPORT_BATCH, importSources } from "../bridge/chat-sources";
import { canRereadChat, importChat, rereadChat, type ImportFileResult } from "../bridge/desktop";
import { parseChat, type ImportedChat } from "../chat/import-chat";

/** How long a failure stays on screen. */
export const NOTICE_MS = 8000;

type Kind = "failed" | "too_large" | "unrecognised" | "empty" | "refresh_failed";
export type ImportNotice = { kind: Kind; n: number } | null;
type Notice = ImportNotice;

function read(file: ImportFileResult): { chat: ImportedChat; id?: number; tail: boolean } | { kind: Kind } | null {
  if (file.outcome === "cancelled") return null;
  if (file.outcome !== "picked") return { kind: file.outcome };
  const parsed = parseChat(file.text);
  return parsed.ok ? { chat: parsed.chat, tail: file.tail === true, ...(file.id !== undefined && { id: file.id }) } : { kind: parsed.error };
}

/** Imports a chat file (#352) and refreshes an imported row; each failure is one fixed line, a cancel shows nothing. */
export function useImportChat(closedTasks: ClosedTasks, onImported: (id: TaskId) => void, onRefreshed?: (id: TaskId) => void) {
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  // The notice and its expiry live here, in the deck's state, so no screen or tab shows its own copy of the clock: switching tabs neither replays
  // an expired failure nor drops a fresh one. A newer failure has a new `n`, so it gets its own full time.
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice((now) => (now === notice ? null : now)), NOTICE_MS);
    return () => window.clearTimeout(id);
  }, [notice]);
  const fail = useCallback((kind: Kind) => setNotice((now) => ({ kind, n: (now?.n ?? 0) + 1 })), []);
  const start = useCallback(async (run: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setNotice(null);
    try { await run(); } finally { working.current = false; setBusy(false); }
  }, []);
  const latest = useRef(0);
  const importFile = useCallback(async () => {
    // The desktop has one native dialog at a time. On the web a click supersedes a pick still pending (it ends as cancelled).
    const desktop = canRereadChat();
    if (desktop && working.current) return;
    const mine = ++latest.current;
    if (desktop) { working.current = true; setBusy(true); }
    setNotice(null);
    try {
      const result = read(await importChat());
      if (result === null || mine !== latest.current) return;
      if ("kind" in result) { fail(result.kind); return; }
      const { chat, id, tail } = result;
      // The chat id is assigned with the row, so the list order and the stored order agree from the start.
      onImported(closedTasks.addImported({ historyId: newHistoryId(), source: chat.source, messages: chat.messages, name: chat.title, folder: chat.folder, truncated: chat.truncated || tail, ...(id !== undefined && { importId: id }) }));
    } finally {
      if (desktop) { working.current = false; setBusy(false); }
    }
  }, [fail, closedTasks, onImported]);
  const refresh = useCallback((task: ClosedTask) => start(async () => {
    if (task.importId === undefined) return;
    const result = read(await rereadChat(task.importId));
    if (result === null || "kind" in result) { fail("refresh_failed"); return; }
    // Only the end of a very large file was read: older messages are not shown, whatever the parser kept.
    closedTasks.replaceImported(task.id, { messages: result.chat.messages, truncated: result.chat.truncated || result.tail });
    onRefreshed?.(task.id);
  }), [start, fail, closedTasks, onRefreshed]);
  return { notice, busy, importFile, refresh };
}

/**
 * The one live region for an import failure, always mounted at deck level so a failure is announced wherever the person is. Fixed text only: never a
 * path, a file name or file content. `quiet`: the same text is shown inline (Settings › Chat history is open), so this copy is for screen readers only.
 */
export function ImportChatNotice({ notice, quiet = false }: { notice: Notice; quiet?: boolean }) {
  const { t } = useTranslation();
  return <p role="status" data-import-notice className={notice && !quiet ? "shrink-0 px-5 py-1.5 text-13 text-warn" : "sr-only"}>{notice ? t(`import.${notice.kind}`) : ""}</p>;
}

/** The same failure, drawn next to the button it came from while Chat history is open (not a live region: the deck's one announces it). */
export function ImportChatInline({ notice }: { notice: Notice }) {
  const { t } = useTranslation();
  return notice ? <p data-import-inline className="m-0 text-13 text-warn">{t(`import.${notice.kind}`)}</p> : null;
}

/**
 * What an import came to. `added`: scan ids kept now. `already`: scan ids whose chat is already kept (same source and origin), not added again.
 * `failed`: could not be read or parsed `tooLarge`: the host refused it as over the import budget (#523).
 * `gone`: no longer the file the scan saw (the list is out of date). `cancelled`: the person stopped it after a batch. `interrupted`: the host could not answer a later batch (busy or unavailable, for example still
 * busy with a slow one), or Clear invalidated the batch in flight. In both, `unread` are the ids not applied (the interrupted batch and those never sent):
 * still worth ticking. A string: nothing was read, retry.
 */
export type FoundBatch = { added: number[]; already: number[]; failed: number; tooLarge: number; gone: number; cancelled: boolean; interrupted: boolean; unread: number[] } | "busy" | "unavailable";

/** What the last import came to, kept by the deck until a picker has shown it: `asked` is how many chats were sent. */
export type FoundResult = { answer: FoundBatch; asked: number };

/** Where an import is: `done` of `total` ticked chats are handled; `stopping`: Cancel was pressed and the batch in flight is the last. */
export type ImportProgress = { done: number; total: number; stopping: boolean } | null;

/**
 * Bulk import from the desktop's scan (#492, #502). It lives in the deck so an import finishes, and is kept, even if Settings is left meanwhile. The ticked
 * chats go to the host in batches of `IMPORT_BATCH` (its per-request memory, size and time caps are unchanged), one batch at a time, each kept as it
 * arrives; `progress` says how far it is and `cancel` stops it after the batch in flight (a request is never abandoned half way). A chat that fails is
 * reported and the rest go on; a batch the host cannot answer stops the import, and that batch and the unsent chats stay ticked (#502 review I2). One import at a time (a second call while one runs answers `busy` and sends nothing). A chat
 * whose (source, origin) is already in the list is not added again, whatever the store did with the first copy (a slow or failed write cannot let it in twice).
 */
export function useImportFound(closedTasks: ClosedTasks, persist: (id: TaskId) => void,
  generation?: () => number | undefined, adopt?: (entry: StoredSummary) => void) {
  const [batching, setBatching] = useState(false);
  const [progress, setProgress] = useState<ImportProgress>(null);
  // The end of the last import, for a picker opened after it started (the person left the tab mid-import, #541). The deck keeps it, not the picker.
  const [result, setResult] = useState<FoundResult | null>(null);
  const ackResult = useCallback(() => setResult(null), []);
  const running = useRef(false);
  const stopAsked = useRef(false);
  const cancel = useCallback(() => {
    if (!running.current || stopAsked.current) return;
    stopAsked.current = true;
    setProgress((now) => (now === null ? now : { ...now, stopping: true }));
  }, []);
  const importFoundBatch = useCallback(async (scan: number, ids: readonly number[]): Promise<FoundBatch> => {
    if (running.current) return "busy";
    if (ids.length === 0) return { added: [], already: [], failed: 0, tooLarge: 0, gone: 0, cancelled: false, interrupted: false, unread: [] };
    running.current = true;
    stopAsked.current = false;
    setBatching(true);
    setResult(null);
    setProgress({ done: 0, total: ids.length, stopping: false });
    let ended: FoundBatch | null = null;
    try {
      const out = { added: [] as number[], already: [] as number[], failed: 0, tooLarge: 0, gone: 0, cancelled: false, interrupted: false, unread: [] as number[] };
      // The pairs kept before the first commit. Adding a chat can evict the oldest one, so the live list is no longer the question: this set is, and
      // it grows with the import.
      const key = (row: string, origin: string | undefined) => `${row}|${origin ?? ""}`;
      // The ids arrive newest chat first (the picker sorts by the chat's own date). Home orders by the time a row was kept, which would be the same
      // millisecond for all of them, so each kept chat gets a stamp one millisecond older than the one before: Home lists them in the picker's order,
      // across batches too (`out.added` only grows).
      const base = Date.now();
      const started = generation?.();
      const seen = new Set(closedTasks.getState().filter((kept) => kept.origin !== undefined).map((kept) => key(kept.source, kept.origin)));
      for (let from = 0; from < ids.length; from += IMPORT_BATCH) {
        const batch = ids.slice(from, from + IMPORT_BATCH);
        const answer = await importSources(scan, batch, started === undefined ? undefined : { generation: started, stamp: base - from });
        if (generation?.() !== started) {
          out.interrupted = true;
          out.unread = ids.slice(from);
          break;
        }
        if (answer === null || typeof answer === "string") {
          // Nothing of the import was read yet: the person can simply try again.
          if (from === 0) return (ended = answer === "busy" ? "busy" : "unavailable");
          // Later on, the chats kept so far stay. The host may still be finishing a slow batch, so asking again at once would only be told busy and
          // wrongly count the rest as unreadable: stop here and leave this batch and the ones not sent ticked, to try again.
          out.interrupted = true;
          out.unread = ids.slice(from);
          break;
        } else {
          for (const [index, item] of answer.items.entries()) {
            if (item.outcome === "already_imported") { out.already.push(item.id); continue; }
            if (item.outcome === "saved") {
              const entry = historySummary(item.entry);
              if (entry?.source !== "closed" || !adopt) { out.failed += 1; continue; }
              adopt(entry);
              out.added.push(item.id);
              continue;
            }
            if (item.outcome === "gone") { out.gone += 1; continue; }
            if (item.outcome === "too_large") { out.tooLarge += 1; continue; }
            if (item.outcome !== "picked") { out.failed += 1; continue; }
            const row = item.source === "codex" ? "imported-codex" : "imported-claude-code";
            if (seen.has(key(row, item.origin))) { out.already.push(item.id); continue; }
            const parsed = parseChat(item.text);
            if (!parsed.ok) { out.failed += 1; continue; }
            const { chat } = parsed;
            persist(closedTasks.addImported({
              historyId: newHistoryId(), source: item.source === "codex" ? "codex" : "claude-code", messages: chat.messages,
              // The host read the title and the work folder from the head of the file (and checked the folder is still a folder); the parser's title
              // stands in when the scan ran out of time before it got to this chat. The folder is the host's alone.
              name: item.title ?? chat.title, folder: item.folder,
              // Only the end of a very large file was read: older messages are not shown, whatever the parser kept.
              truncated: chat.truncated || item.tail, importId: item.importId, origin: item.origin, importedAt: base - from - index,
            }));
            seen.add(key(row, item.origin));
            out.added.push(item.id);
          }
        }
        const next = from + batch.length;
        setProgress({ done: next, total: ids.length, stopping: stopAsked.current });
        if (stopAsked.current && next < ids.length) { out.cancelled = true; out.unread = ids.slice(next); break; }
      }
      return (ended = out);
    } finally {
      running.current = false;
      stopAsked.current = false;
      setBatching(false);
      setProgress(null);
      if (ended !== null) setResult({ answer: ended, asked: ids.length });
    }
  }, [closedTasks, persist, generation, adopt]);
  return { importFoundBatch, batching, progress, cancel, result, ackResult };
}
