import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClosedTask, ClosedTasks } from "../bridge/closed-tasks";
import type { TaskId } from "../bridge/management";
import { importChat, rereadChat, type ImportFileResult } from "../bridge/desktop";
import { parseChat, type ImportedChat } from "../chat/import-chat";

type Kind = "failed" | "too_large" | "unrecognised" | "empty" | "refresh_failed";
type Notice = { kind: Kind; n: number } | null;

function read(file: ImportFileResult): { chat: ImportedChat; id?: number } | { kind: Kind } | null {
  if (file.outcome === "cancelled") return null;
  if (file.outcome !== "picked") return { kind: file.outcome };
  const parsed = parseChat(file.text);
  return parsed.ok ? { chat: parsed.chat, ...(file.id !== undefined && { id: file.id }) } : { kind: parsed.error };
}

/** Imports a chat file (#352) and refreshes an imported row; each failure is one fixed line, a cancel shows nothing. */
export function useImportChat(closedTasks: ClosedTasks, onImported: (id: TaskId) => void) {
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const fail = useCallback((kind: Kind) => setNotice((now) => ({ kind, n: (now?.n ?? 0) + 1 })), []);
  const start = useCallback(async (run: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setNotice(null);
    try { await run(); } finally { working.current = false; setBusy(false); }
  }, []);
  const importFile = useCallback(() => start(async () => {
    const result = read(await importChat());
    if (result === null) return;
    if ("kind" in result) { fail(result.kind); return; }
    const { chat, id } = result;
    onImported(closedTasks.addImported({ source: chat.source, messages: chat.messages, truncated: chat.truncated, ...(id !== undefined && { importId: id }) }));
  }), [start, fail, closedTasks, onImported]);
  const refresh = useCallback((task: ClosedTask) => start(async () => {
    if (task.importId === undefined) return;
    const result = read(await rereadChat(task.importId));
    if (result === null || "kind" in result) { fail("refresh_failed"); return; }
    closedTasks.replaceImported(task.id, { messages: result.chat.messages, truncated: result.chat.truncated });
  }), [start, fail, closedTasks]);
  return { notice, busy, importFile, refresh };
}

/** The result line, always mounted so a change is announced. Fixed text only: never a path, a file name or file content. */
export function ImportChatNotice({ notice }: { notice: Notice }) {
  const { t } = useTranslation();
  const [shown, setShown] = useState<Notice>(notice);
  useEffect(() => { setShown(notice); }, [notice]);
  useEffect(() => {
    if (!shown) return;
    const id = window.setTimeout(() => setShown(null), 8000);
    return () => window.clearTimeout(id);
  }, [shown]);
  return <p role="status" data-import-notice className={shown ? "shrink-0 px-5 py-1.5 text-13 text-warn" : "sr-only"}>{shown ? t(`import.${shown.kind}`) : ""}</p>;
}
