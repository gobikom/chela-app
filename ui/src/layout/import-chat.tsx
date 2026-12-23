import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedTask, ClosedTasks } from "../bridge/closed-tasks";
import { newHistoryId } from "../bridge/chat-history";
import type { TaskId } from "../bridge/management";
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
      onImported(closedTasks.addImported({ historyId: newHistoryId(), source: chat.source, messages: chat.messages, truncated: chat.truncated || tail, ...(id !== undefined && { importId: id }) }));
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
