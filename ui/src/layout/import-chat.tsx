import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedTask, ClosedTasks } from "../bridge/closed-tasks";
import { newHistoryId } from "../bridge/chat-history";
import type { TaskId } from "../bridge/management";
import { importSources } from "../bridge/chat-sources";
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
 * What a picker batch came to. `added`: scan ids kept now. `already`: scan ids whose chat is already kept (same source and origin), not added again.
 * `failed`: could not be read or parsed. `tooLarge`: the host refused it as over the import budget (#523). `gone`: no longer the file the scan saw (the list is out of date). A string: nothing was read, retry.
 */
export type FoundBatch = { added: number[]; already: number[]; failed: number; tooLarge: number; gone: number } | "busy" | "unavailable";

/**
 * Bulk import from the desktop's scan (#492). It lives in the deck so a batch finishes, and is kept, even if Settings is left meanwhile. One batch
 * at a time (a second call while one runs answers `busy` and sends nothing). A chat whose (source, origin) is already in the list is not added
 * again, whatever the store did with the first copy (a slow or failed write cannot let it in twice).
 */
export function useImportFound(closedTasks: ClosedTasks, persist: (id: TaskId) => void) {
  const [batching, setBatching] = useState(false);
  const running = useRef(false);
  const importFoundBatch = useCallback(async (scan: number, ids: readonly number[]): Promise<FoundBatch> => {
    if (running.current) return "busy";
    running.current = true;
    setBatching(true);
    try {
      const answer = await importSources(scan, ids);
      if (answer === null || typeof answer === "string") return answer === "busy" ? "busy" : "unavailable";
      const out = { added: [] as number[], already: [] as number[], failed: 0, tooLarge: 0, gone: 0 };
      // The pairs kept before the first commit. Adding a chat can evict the oldest one, so the live list is no longer the question: this set is, and
      // it grows with the batch.
      const key = (row: string, origin: string | undefined) => `${row}|${origin ?? ""}`;
      // The batch arrives newest chat first (the picker sorts by the chat's own date). Home orders by the time a row was kept, which would be the same
      // millisecond for all of them, so each kept chat gets a stamp one millisecond older than the one before: Home lists them in the batch's order.
      const base = Date.now();
      const seen = new Set(closedTasks.getState().filter((kept) => kept.origin !== undefined).map((kept) => key(kept.source, kept.origin)));
      for (const item of answer.items) {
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
          truncated: chat.truncated || item.tail, importId: item.importId, origin: item.origin, importedAt: base - out.added.length,
        }));
        seen.add(key(row, item.origin));
        out.added.push(item.id);
      }
      return out;
    } finally {
      running.current = false;
      setBatching(false);
    }
  }, [closedTasks, persist]);
  return { importFoundBatch, batching };
}
